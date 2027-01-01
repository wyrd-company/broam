// Budget page controller (`sidebar-page` contribution for `wyrd.broam`).
import { broamStore, callBroam } from "./api.mjs";
import { renderBanners, renderLoadingSkeleton, renderToasts } from "./banners.mjs";
import { checkActiveDrag } from "./bar.mjs";
import { renderProjects, renderRows } from "./budgets.mjs";
import { captureFocus, controlIdentityKey, createElements, createNodeCache, createRoot, focusByKey, patchChildren, renderSection, restoreFocus, reuseButton } from "./dom.mjs";
import { PAGES, readParts, pageData, renderListSkeleton, renderNavigation, renderOtherPage, withChoices } from "./pages.mjs";
import { providerColumns, providerPools } from "./providers.mjs";
import { andList, coveredByEpic, DIVISION_CHANGED_MESSAGE, formatLongTime, isUnchangedShare, parsePercentInput, payloadSignature, pct, rebaseField, sameShareState, shareFieldState, startingShareOf, targetKey, targetName } from "./format.mjs";
import { openFromNotice } from "./from-notice.mjs";
import { createFormsController, MAX_REVISION_SYNC, renderAddBudget, renderDivided, renderEditBudget } from "./forms.mjs";
import { openResetForm } from "./expected-reset.mjs";
import { createSeparateShares } from "./separate-shares.mjs";
import { formForLimit } from "./old-limit.mjs";
import { renderReady } from "./lists.mjs";
import { renderReporting, REPORT_STYLES, startReport } from "./reporting.mjs";
import { isWatchingNotices, knownNotices, noticeCount, readNotices } from "./notices.mjs";
import { openEnvironment } from "./environments.mjs";
import { enforcementMode } from "./status.mjs";
import { LIST_STYLES } from "./list-styles.mjs";
import { FORM_STYLES } from "./form-styles.mjs";
import { STYLES } from "./styles.mjs";
import { renderProviderHead } from "./week.mjs";

const NARROW_BREAKPOINT = 720;
const REFRESH_INTERVAL_MS = 30_000;
const NOTICE_MS = 8_000;

export function mountBudgetPage({ element, host, signal, scope }) {
  const doc = element.ownerDocument;
  const win = doc.defaultView;
  const root = createRoot(element, STYLES + LIST_STYLES + REPORT_STYLES + FORM_STYLES);
  const h = createElements(doc);
  const shell = h("div", { class: "broam" });
  root.append(shell);
  const nodeCache = createNodeCache(shell);

  const unsubSettings = broamStore.subscribeHost(host, signal);

  const measureWidth = () =>
    shell.getBoundingClientRect?.().width ||
    element.getBoundingClientRect?.().width ||
    element.parentElement?.getBoundingClientRect?.().width ||
    win?.innerWidth ||
    1280;

  let overviewReadAt = -Infinity;
  const state = {
    overview: null,
    drawnOverviewRevision: null,
    drawnDivisionRevision: null,
    loading: true,
    callerVerified: false,
    transport: null,
    narrow: measureWidth() <= NARROW_BREAKPOINT,
    selectedPoolId: null,
    drag: null,
    keyDrag: null,
    barConflictMessage: null,
    draft: null,
    page: "budgets",
    notificationCount: null,
    report: startReport(),
    wide: measureWidth() >= 1400,
    columns: new Map(),
    rows: new Map(),
    choices: null,
    choosing: null,
    detailError: null,
    envError: null,
    openEnvironments: new Set(),
    leaving: null,
    editForm: null,
    addForm: null,
    promoForm: null,
    resetForm: null,
    splitForm: null,
    readyForm: null,
    moves: Promise.resolve(),
    notice: null,
    undoExpanded: false,
    copiedKey: null,
  };

  let overviewController = null;
  let previewController = null;
  let previewTimer = null;
  let noticeTimer = null;
  let copyTimer = null;
  let refreshInterval = null;
  let pendingFocusKeys = [];
  let pendingAllowFocusEntry = false;
  let activeDrag = null;
  let lastShareReturnFocus = null;
  let lastActionReturnFocus = null;
  const activePressFocus = new Map();

  const registerActiveDrag = (record, expected = null) => {
    if (record === null) {
      if (expected === null || activeDrag === expected) activeDrag = null;
      return;
    }
    if (activeDrag && activeDrag !== record) {
      const prev = activeDrag;
      activeDrag = null;
      prev.cancel?.();
    }
    activeDrag = record;
  };

  const cancelActiveDrag = () => {
    if (activeDrag) {
      const prev = activeDrag;
      activeDrag = null;
      prev.cancel?.();
    }
  };

  const endGestureAndRebaseDraft = (endedDrag, res) => {
    const shareChanged = res.reason === "share-changed";
    if (!state.draft) {
      if (shareChanged) state.barConflictMessage = DIVISION_CHANGED_MESSAGE;
      return;
    }
    const hadEntry = state.draft.entries.delete(endedDrag.key);
    if (state.draft.typing?.key === endedDrag.key) state.draft.typing = null;
    if (shareChanged && (hadEntry || state.draft.entries.size > 0 || state.draft.typing)) {
      state.draft.conflictMessage = DIVISION_CHANGED_MESSAGE;
    }
    if (rebaseShareDraft(state.draft, state.overview)) {
      scheduleDraftPreview(true, { keepConflict: true, resetSync: false });
    } else {
      const hadConflict = shareChanged || Boolean(state.draft.conflictMessage);
      previewController?.abort();
      previewTimer = clearTimer(previewTimer);
      state.draft = null;
      if (hadConflict) state.barConflictMessage = DIVISION_CHANGED_MESSAGE;
    }
  };

  const validateActiveGestures = () => {
    const checkCtx = { sessionId: broamStore.sessionId, overview: state.overview };
    if (activeDrag) {
      const ended = activeDrag;
      const res = checkActiveDrag(ended, checkCtx);
      if (!res.holds) {
        cancelActiveDrag();
        state.drag = null;
        endGestureAndRebaseDraft(ended, res);
      }
    }
    if (state.keyDrag) {
      const ended = state.keyDrag;
      const res = checkActiveDrag(ended, checkCtx);
      if (!res.holds) {
        state.keyDrag = null;
        endGestureAndRebaseDraft(ended, res);
      }
    }
  };

  const getPresses = () => (state.callerVerified ? broamStore.getPresses(host, signal).filter((p) => !p.scopeKey.startsWith("thread:")) : []);
  const getPress = (scopeKey) => (state.callerVerified ? broamStore.getPress(scopeKey, host, signal) : null);
  const hasOpenPress = (scopeKey) => (state.callerVerified ? broamStore.hasOpenPress(scopeKey, host, signal) : false);
  const getUndos = () => (state.callerVerified ? broamStore.getUndos(host, signal) : []);
  const getEnforcementMode = () => enforcementMode(state);
  const isUnreachable = () => state.transport?.kind === "unreachable";
  const isPageVisible = () => doc.visibilityState !== "hidden";

  /** Single source of the division revision for every press on the page. */
  function revisionForPress(source = null) {
    if (source && "rowsRevision" in source) {
      return source.rowsRevision;
    }
    if (source?.scope === "division") {
      return state.drawnDivisionRevision;
    }
    return state.drawnOverviewRevision;
  }

  /** Single mutation guard: decides whether a new change may be sent now from what the last overview established. */
  const canSendChange = (ownScope = null) =>
    state.callerVerified &&
    !state.loading &&
    Boolean(state.overview) &&
    !state.transport &&
    !getPresses().some((p) => (p.stage === "saving" || p.stage === "checking") && p.scopeKey !== ownScope);
  const mutationsDisabled = () => !canSendChange();

  /** Whether the page shows what is so now, and not what was last seen. */
  const isCurrent = () => state.callerVerified && !state.transport && Date.now() - overviewReadAt < 2 * REFRESH_INTERVAL_MS;

  const clearTimer = (id) => {
    if (id !== null) clearTimeout(id);
    return null;
  };

  function clearNotice() {
    noticeTimer = clearTimer(noticeTimer);
    state.notice = null;
  }

  /** `epic` is the one that it says something of, which ends with that epic. */
  function showNotice({ text, isError = false, renderNow = true, epic = null }) {
    noticeTimer = clearTimer(noticeTimer);
    state.notice = { text, isError, epic };
    if (!isError) {
      noticeTimer = setTimeout(() => {
        state.notice = null;
        render();
      }, NOTICE_MS);
    }
    if (renderNow) render();
  }

  function copyCommand(text, copyId) {
    win?.navigator?.clipboard?.writeText?.(text).catch(() => {});
    state.copiedKey = copyId;
    copyTimer = clearTimer(copyTimer);
    copyTimer = setTimeout(() => {
      state.copiedKey = null;
      render();
    }, 1500);
    render();
  }

  let currentLocation = scope?.location ?? { path: "" };
  let countController;
  /** The address whose environment or form is open already. Reading the page again does not open it again. */
  let openedAt = null;

  /** Whether the count is at hand. While the icon has its dot, whatever keeps that reads for the page too. */
  const takeCount = () => {
    const known = knownNotices();
    state.notificationCount = known && noticeCount(known);
    return known !== null && isWatchingNotices();
  };

  /** Whether the open page needs no question of its own, because the dot asks, also after a change. */
  const isTold = () => state.page === "notifications" && isWatchingNotices();

  /** Shows what came of a question for the notifications, whoever in this window asked it. */
  function takeNotices(answer) {
    state.loading = false;
    takeCount();
    if (answer.ok) {
      state.callerVerified = true;
      state.overview = pageData("notifications", answer.result);
      overviewReadAt = Date.now();
      state.transport = null;
    } else takeFailure(answer);
    render();
  }

  async function readCount(landing = false) {
    countController?.abort();
    if (!takeCount()) {
      const controller = countController = new AbortController();
      const answer = await readNotices(host, { signal: controller.signal, viewSignal: signal }, { again: !isWatchingNotices() });
      if (controller.signal.aborted || signal.aborted || answer.kind === "session_changed") return;
    }
    if (landing && !currentLocation.path) navigate(state.notificationCount ? "notifications" : "budgets", {}, true);
    else render();
  }

  /** Opens what a notification leads to on Budgets. */
  async function openNotice(id) {
    const find = () => knownNotices()?.notifications.find((one) => one.id === id);
    const at = openedAt = currentLocation;
    if (!find()) await readNotices(host, { signal, viewSignal: signal });
    const entry = find();
    if (entry && !signal.aborted && at === currentLocation) openFromNotice(ctx, entry);
  }

  function navigate(path, search = {}, replace = false) {
    host.navigate({ path, search }, { replace });
    changePage({ path, search });
  }

  function changePage(location) {
    if (location.path === currentLocation.path && JSON.stringify(location.search) === JSON.stringify(currentLocation.search)) return;
    currentLocation = location;
    if (!location.path) return void readCount(true);
    if (location.path === "notifications") countController?.abort();
    state.leaving = null;
    const path = Object.hasOwn(PAGES, location.path) ? location.path : "budgets";
    if (location.search?.open) state.columns.set(location.search.open, true);
    if (state.page !== path) {
      clearReads();
      forms.dispose();
      separateShares.stop();
      cancelActiveDrag();
      previewController?.abort();
      previewTimer = clearTimer(previewTimer);
      Object.assign(state, { overview: null, callerVerified: false, transport: null, loading: true, page: path,
        drag: null, keyDrag: null, draft: null, addForm: null, editForm: null, readyForm: null, promoForm: null, resetForm: null, splitForm: null });
      setPendingFocus("tab-" + path);
    }
    void loadOverview();
  }

  function clearReads() {
    for (const row of state.rows.values()) row.controller.abort();
    state.rows.clear();
    state.choosing?.controller.abort();
    state.choosing = null;
    state.choices = null;
  }

  async function loadRow(id) {
    const old = state.rows.get(id);
    old?.controller.abort();
    const controller = new AbortController();
    const row = { controller, data: old?.data };
    state.rows.set(id, row);
    if (old?.error) render();
    const answer = await readParts(host, "budget", { budget: id }, { signal: controller.signal, viewSignal: signal });
    if (signal.aborted || controller.signal.aborted) return;
    if (answer.ok) row.data = answer.result;
    else row.error = answer.refused?.message ?? answer.message;
    render();
  }

  function toggleRow(id) {
    if (state.rows.has(id)) {
      state.rows.get(id).controller.abort();
      state.rows.delete(id);
      if (state.addForm?.key.startsWith("project:") && id === "unassigned") forms.closeAddForm();
    } else void loadRow(id);
    render();
  }

  async function choose(open) {
    state.choosing?.controller.abort();
    const controller = new AbortController();
    state.choosing = { controller, open };
    if (open) render();
    const answer = await readParts(host, "choices", {}, { signal: controller.signal, viewSignal: signal });
    if (signal.aborted || controller.signal.aborted) return;
    if (!answer.ok) {
      state.choosing.error = answer.refused?.message ?? answer.message;
      render();
      return;
    }
    state.choosing = null;
    state.choices = answer.result;
    state.overview = withChoices(state.overview, state);
    if (open) open();
    else reconcileForms();
    render();
  }

  function reconcileForms() {
    if (state.addForm?.rebasePending) {
      state.addForm.rebasePending = false;
      forms.scheduleAddPreview(true, { keepConflict: true, resetSync: false });
    } else if (state.addForm) forms.reconcileAddSelectOnOverview(state.overview);
    if (state.editForm?.rebasePending) {
      state.editForm.rebasePending = false;
      forms.scheduleEditPreview(true, { keepConflict: true, resetSync: false });
    }
  }

  async function loadOverview({ silent = false } = {}) {
    if (signal?.aborted) return;
    broamStore.syncSession(host, signal);
    overviewController?.abort();
    const controller = new AbortController();
    overviewController = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    if (!silent && !state.overview) {
      state.loading = true;
      render();
    }
    const answerGeneration = broamStore.answerGeneration;
    const path = state.page;
    const wasFirstRun = state.overview?.["limits-set"] === false;
    const by = path === "reporting" ? state.report.view : null;
    if (path === "notifications") {
      const found = await readNotices(host, { signal: combined, viewSignal: signal }, { again: silent || Boolean(state.transport) });
      if (!combined.aborted && found.kind !== "cancelled" && found.kind !== "session_changed") takeNotices(found);
      return;
    }
    const answer = await readParts(host, by ? "report" : path, by ? { by } : {}, { signal: combined, viewSignal: signal });
    if (signal?.aborted || answer.kind === "session_changed" || (controller.signal.aborted && answer.kind !== "unauthenticated")) return;

    state.loading = false;
    if (answer.ok) {
      const callerSync = broamStore.syncCaller(answer.result.caller, answer.sessionId);
      if (callerSync.changed) return;
      answer.result = pageData(path, answer.result);
      if (path === "budgets" && !broamStore.setOverview(answer.result, callerSync.sessionId, { answerGeneration })) return;
      state.callerVerified = true;
      state.overview = answer.result;
      if (by) state.report.seen[by] = answer.result;
      overviewReadAt = Date.now();
      state.transport = null;
      if (path !== "budgets") {
        const named = path === "environments" && openedAt !== currentLocation ? currentLocation.search?.environment : null;
        if (named) setPendingFocus(openEnvironment(state, named));
        openedAt = currentLocation;
        render();
        if (named) root.getElementById("env-" + named)?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      state.overview = withChoices(state.overview, state);
      validateActiveGestures();
      if (state.envError && !answer.result.workspaces?.some((w) => w.id === state.envError.workspaceId)) {
        state.envError = null;
      }
      if (state.selectedPoolId && !answer.result.division.pools.some((p) => p.id === state.selectedPoolId)) {
        state.selectedPoolId = null;
      }
      const budgets = state.overview.division.budgets;
      if (wasFirstRun && state.overview["limits-set"]) {
        state.rows.get("unassigned")?.controller.abort();
        state.rows.delete("unassigned");
      }
      if (!state.overview["limits-set"] && state.overview.environments && !state.rows.has("unassigned")) void loadRow("unassigned");
      else for (const [id, row] of state.rows) {
        if (budgets.some((b) => b.id === id)) void loadRow(id);
        else {
          row.controller.abort();
          state.rows.delete(id);
        }
      }
      if (state.editForm && !answer.result.division.budgets.some((b) => b.id === state.editForm.budgetId)) {
        const msg = state.editForm.conflictMessage || "This budget was removed.";
        forms.closeEditForm();

        showNotice({ text: msg, isError: true, renderNow: false });
      }
      if (state.draft?.rebasePending) {
        state.draft.rebasePending = false;
        scheduleDraftPreview(true, { keepConflict: true, resetSync: false });
      }
      if (!state.choosing && (state.addForm || state.editForm || state.readyForm)) void choose();
      if (currentLocation.search?.from && openedAt !== currentLocation) void openNotice(currentLocation.search.from);
    } else takeFailure(answer);
    render();
  }

  function takeFailure(answer) {
    if (answer.kind === "unauthenticated") {
      state.transport = { kind: "unauthenticated", code: answer.code, message: answer.message };
      state.callerVerified = false;
      state.overview = null;
      clearPendingRebases(answer.message);
    } else if (answer.kind === "refused") {
      state.transport = { kind: "refused", code: answer.refused.code, message: answer.refused.code === "invalid-call" ? "Update the Broam service to use this page." : answer.refused.message };
      clearPendingRebases(answer.refused.message);
    } else if (answer.kind !== "cancelled") {
      state.transport = { kind: answer.kind, code: answer.code, message: answer.message };
      clearPendingRebases(answer.message);
    }
  }

  function clearPendingRebases(message) {
    for (const item of [state.draft, state.addForm, state.editForm]) {
      if (item?.rebasePending) {
        item.rebasePending = false;
        item.previewing = false;
        item.previewError = message;
      }
    }
  }

  function rebaseShareDraft(draft, nextOverview) {
    if (!draft) return false;
    if (draft.poolId !== null && !(nextOverview?.division?.pools ?? []).some((p) => p.id === draft.poolId)) {
      return false;
    }
    const prevOverview = draft.rowsOverview ?? nextOverview;
    const budgetIds = new Set((nextOverview?.division?.budgets ?? []).map((b) => b.id));
    let hadConflict = false;

    const touched = new Map();
    for (const [k, entry] of [...draft.entries.entries()]) {
      if (entry.target.kind === "budget" && !budgetIds.has(entry.target.budget)) {
        draft.entries.delete(k);
        continue;
      }
      touched.set(k, entry.target);
    }
    if (draft.typing) {
      if (draft.typing.target?.kind === "budget" && !budgetIds.has(draft.typing.target.budget)) {
        draft.typing = null;
      } else if (draft.typing.target) {
        touched.set(draft.typing.key, draft.typing.target);
      }
    }

    for (const [k, target] of touched.entries()) {
      // A provider edit is one intention. A concurrent edit on any of its
      // allowances invalidates that intention, even if the first is unchanged.
      const pools = providerPools(prevOverview.division, draft.poolId);
      const nextPools = providerPools(nextOverview.division, draft.poolId);
      let moved = JSON.stringify(pools) !== JSON.stringify(nextPools);
      let changed = false;
      const entry = draft.entries.get(k);
      const raw = entry ?? (draft.typing?.key === k ? draft.typing : null);
      for (const id of pools) {
        const prevBase = startingShareOf(prevOverview.division, target, id);
        const nextBase = startingShareOf(nextOverview.division, target, id);
        const current = raw ? shareFieldState(prevBase, raw, id) : prevBase;
        const res = rebaseField({ prevBase, nextBase, current, same: sameShareState });
        moved ||= !sameShareState(prevBase, nextBase);
        changed ||= res.changed;
      }
      if (moved || !changed) draft.entries.delete(k);
      if (moved) {
        if (draft.typing?.key === k) draft.typing.text = String(startingShareOf(nextOverview.division, target, draft.poolId).share ?? "");
        if (entry) hadConflict = true;
      }
    }

    if (hadConflict) draft.conflictMessage = DIVISION_CHANGED_MESSAGE;
    draft.rowsOverview = nextOverview;
    draft.rowsRevision = nextOverview?.division?.revision ?? null;
    return draft.entries.size > 0 || draft.typing !== null;
  }

  function ensureDraft(poolId) {
    if (!state.draft || state.draft.poolId !== poolId) {
      previewController?.abort();
      previewTimer = clearTimer(previewTimer);
      state.splitForm = null;
      separateShares.stop();
      state.draft = {
        poolId,
        entries: new Map(),
        typing: null,
        rowsOverview: state.overview,
        rowsRevision: state.overview?.division?.revision ?? null,
        syncAttempts: 0,
        previewing: false,
        effect: null,
        previewedKey: null,
        previewError: null,
        refusal: null,
        conflictMessage: null,
        rebasePending: false,
        parseErrors: new Map(),
        saveError: null,
      };
    }
    return state.draft;
  }

  function shareControlFocusKey(target, at) {
    const key = targetKey(target);
    if (at === "bar") return `bar-share-${key}`;
    return `row-share-${key}`;
  }

  function clearDraft({ restoreReturnFocus = true } = {}) {
    previewController?.abort();
    previewTimer = clearTimer(previewTimer);
    cancelActiveDrag();
    const returnKey = lastShareReturnFocus;
    lastShareReturnFocus = null;
    state.draft = null;
    state.drag = null;
    state.keyDrag = null;
    state.barConflictMessage = null;
    if (restoreReturnFocus && returnKey) setPendingFocus(returnKey, "add-budget-btn");
    render();
  }

  function buildShareChanges(draft) {
    const targets = [];
    const parseErrors = new Map();
    for (const [key, entry] of draft.entries.entries()) {
      const parsed = entry.clear ? { ok: true, value: null } : parsePercentInput(entry.text);
      if (!parsed.ok) parseErrors.set(key, parsed.message);
      else targets.push({ target: entry.target, share: parsed.value });
    }
    const pools = providerPools(draft.rowsOverview.division, draft.poolId);
    const changes = targets.flatMap(({ target, share }) => pools.map((pool) => ({ target, pool, share })));
    return { changes, targets, parseErrors };
  }

  function scheduleDraftPreview(immediate = false, { keepConflict = false, resetSync = true } = {}) {
    const draft = state.draft;
    if (!draft) return;
    previewController?.abort();
    previewTimer = clearTimer(previewTimer);
    if (resetSync) draft.syncAttempts = 0;
    if (!keepConflict) draft.conflictMessage = null;
    if (!rebaseShareDraft(draft, state.overview)) {
      const msg = draft.conflictMessage;
      state.draft = null;
      if (msg) showNotice({ text: msg, isError: true, renderNow: false });
      render();
      return;
    }
    draft.saveError = null;
    draft.previewError = null;
    draft.previewedKey = null;
    draft.rebasePending = false;
    // Clear stale preview immediately so bar and table always show all of a preview or none of it.
    draft.effect = null;

    const { changes, parseErrors } = buildShareChanges(draft);
    draft.parseErrors = parseErrors;
    if (changes.length === 0 || parseErrors.size > 0) {
      draft.previewing = false;
      draft.refusal = null;
      render();
      return;
    }

    const sig = payloadSignature({ changes });
    const requestedRevision = draft.rowsRevision;
    const run = async () => {
      const controller = new AbortController();
      previewController = controller;
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      draft.previewing = true;
      draft.refusal = null;
      draft.previewError = null;
      render();
      const answer = await callBroam(host, "shares.preview", { changes }, { signal: combined, viewSignal: signal });
      if (signal?.aborted || controller.signal.aborted || state.draft !== draft || answer.kind === "session_changed") return;
      if (answer.ok) {
        if (requestedRevision !== null && answer.result.division.revision !== requestedRevision) {
          draft.effect = null;
          draft.previewedKey = null;
          if (draft.syncAttempts < MAX_REVISION_SYNC) {
            draft.syncAttempts += 1;
            draft.rebasePending = true;
            draft.previewing = true;
            render();
            void loadOverview({ silent: true });
            return;
          }
          draft.previewing = false;
          draft.previewError = "The division of the week changed since you saw it.";
          render();
          return;
        }
        draft.syncAttempts = 0;
        draft.previewing = false;
        draft.effect = answer.result;
        draft.previewedKey = sig;
        draft.previewError = null;
        draft.refusal = null;
      } else if (answer.kind === "refused") {
        draft.effect = null;
        draft.previewedKey = null;
        if (answer.refused.code === "not-found" && draft.syncAttempts < 1) {
          draft.syncAttempts += 1;
          draft.rebasePending = true;
          draft.previewing = true;
          render();
          void loadOverview({ silent: true });
          return;
        }
        draft.previewing = false;
        draft.refusal = answer.refused;
      } else if (answer.kind !== "cancelled") {
        draft.previewing = false;
        draft.effect = null;
        draft.previewedKey = null;
        draft.previewError = answer.message;
      } else {
        draft.previewing = false;
      }
      render();
    };

    if (immediate) void run();
    else {
      draft.previewing = true;
      render();
      previewTimer = setTimeout(() => void run(), 120);
    }
  }

  function buildShareSavePayload(draft = state.draft) {
    if (!draft) return null;
    const { changes, parseErrors } = buildShareChanges(draft);
    if (changes.length === 0 || parseErrors.size > 0) return null;
    return { revision: revisionForPress(draft), changes };
  }

  function canSaveDraft(draft = state.draft) {
    if (!canSendChange() || !draft || hasOpenPress("shares") || draft.previewing || draft.refusal || draft.parseErrors.size > 0 || !draft.effect) return false;
    if (draft.rowsRevision === null || draft.effect.division.revision !== draft.rowsRevision) return false;
    const { changes, parseErrors } = buildShareChanges(draft);
    if (changes.length === 0 || parseErrors.size > 0) return false;
    return draft.previewedKey === payloadSignature({ changes });
  }

  function previewShareResets(targets, poolId) {
    const draft = ensureDraft(poolId);
    const baseDivision = (draft.rowsOverview ?? state.overview)?.division;
    for (const target of targets) {
      if (providerPools(baseDivision, poolId).some((id) => startingShareOf(baseDivision, target, id).differs)) {
        draft.entries.set(targetKey(target), { target, text: "", clear: true });
      }
    }
    scheduleDraftPreview(true);
  }

  function setDraftEntry(target, text, poolId, { immediate = false, clear = false } = {}) {
    state.barConflictMessage = null;
    const draft = ensureDraft(poolId);
    const key = targetKey(target);
    if (draft.typing?.key === key) draft.typing.text = clear ? "" : text;
    const baseDivision = (draft.rowsOverview ?? state.overview)?.division;
    const starting = startingShareOf(baseDivision, target, poolId);
    if (clear) {
      if (isUnchangedShare(starting, { clear: true }, poolId)) draft.entries.delete(key);
      else draft.entries.set(key, { target, text, clear: true });
    } else {
      const parsed = parsePercentInput(text);
      if (parsed.ok && providerPools(baseDivision, poolId).every((id) => isUnchangedShare(startingShareOf(baseDivision, target, id), { share: parsed.value }, id))) {
        draft.entries.delete(key);
      } else {
        draft.entries.set(key, { target, text, clear: false });
      }
    }
    scheduleDraftPreview(immediate);
  }

  function startTypingShare(target, at, poolId, initialText) {
    state.keyDrag = null;
    state.barConflictMessage = null;
    const draft = ensureDraft(poolId);
    const key = targetKey(target);
    const baseDivision = (draft.rowsOverview ?? state.overview)?.division;
    const starting = startingShareOf(baseDivision, target, poolId);
    const existingEntry = draft.entries.get(key);
    const seedText =
      initialText !== undefined
        ? String(initialText)
        : existingEntry && !existingEntry.clear
          ? existingEntry.text
          : starting.exists && starting.share !== null
            ? String(starting.share)
            : "";
    draft.typing = { key, target, at, poolId, text: seedText };
    lastShareReturnFocus = shareControlFocusKey(target, at);
    if (initialText !== undefined) {
      const parsed = parsePercentInput(String(initialText));
      if (!parsed.ok || !isUnchangedShare(starting, { share: parsed.value, clear: false }, poolId)) {
        draft.entries.set(key, { target, text: String(initialText), clear: false });
        scheduleDraftPreview(true);
      } else {
        draft.entries.delete(key);
        render();
      }
    } else {
      render();
    }
    const focusPrefix = at === "bar" ? `bar-share-${key}` : `row-share-${key}`;
    setPendingFocus(`${focusPrefix}-input`);
    render();
  }

  function applyPressCleanup(press) {
    if (press.scopeKey === "shares") {
      state.splitForm = null;
      state.draft = null;
      state.keyDrag = null;
      state.barConflictMessage = null;
      return;
    }
    if (press.scopeKey === "budget.add") {
      state.addForm = null;
      return;
    }
    if (press.scopeKey.startsWith("budget.edit:")) {
      const budgetId = press.scopeKey.slice("budget.edit:".length);
      if (
        state.editForm?.budgetId === budgetId &&
        state.editForm.name.trim() === press.payload.name &&
        JSON.stringify(state.editForm.covers) === JSON.stringify(press.payload.covers)
      ) {
        state.editForm = null;
      }
      return;
    }
    if (press.scopeKey.startsWith("reset:")) {
      state.resetForm = null;
      return;
    }
    if (press.scopeKey.startsWith("promo:")) {
      const poolId = press.scopeKey.slice("promo:".length);
      if (state.promoForm?.poolId === poolId) state.promoForm = null;
    }
  }

  function isFocusStillAtPress(scopeKey) {
    const origin = activePressFocus.get(scopeKey);
    activePressFocus.delete(scopeKey);
    if (!origin?.key) return false;
    const current = captureFocus(root);
    return Boolean(current?.key && current.key === origin.key);
  }

  let lastSettledBySelf = null;
  /** A control that the page has only once it has read the overview again, and where the focus rests until then. */
  let awaitedFocus = null;

  /**
   * Synchronously settles a press outcome on the mounted page the instant `broamStore` finishes it,
   * with no await in between. Overview refresh runs separately afterward in the background.
   */
  function settlePressOutcome(answer, { onOk, okFocus, staysPut = false, onRefused, refusedFocus, onLocalError } = {}) {
    if (signal?.aborted || answer.kind === "session_changed" || answer.kind === "blocked" || answer.kind === "missing") {
      if (answer.press?.scopeKey) activePressFocus.delete(answer.press.scopeKey);
      return answer;
    }
    const press = answer.press;

    if (answer.ok) {
      const focusStillHere = isFocusStillAtPress(press.scopeKey);
      // The receiving budget keeps the finished epic and its Undo together.
      const hasOwnLine = press.action === "epic.finish" && state.page === "budgets";
      const parent = hasOwnLine && (state.overview.division.budgets.find((b) => b.id === press.payload.epic)?.product ?? "unassigned");
      if (state.page === "budgets" && broamStore.overview) state.overview = withChoices(broamStore.overview, state);
      applyPressCleanup(press);
      onOk?.(answer.result, press);

      if (press.isUndo) {
        if (getUndos().length <= 1) state.undoExpanded = false;
        showNotice({ text: answer.summaryText, isError: false, renderNow: false, epic: press.meta?.epic ?? null });
      } else if (hasOwnLine) {
        // That this epic goes on, as an undo said before, is not so any more.
        if (state.notice?.epic === press.payload.epic) clearNotice();
        if (!state.rows.has(parent)) void loadRow(parent);
      } else if (!answer.addedUndo) {
        showNotice({ text: answer.summaryText, isError: false, renderNow: false });
      }

      if (focusStillHere && !hasOwnLine) {
        const extraTargets = okFocus ? okFocus(answer.result, press) : [];
        if (answer.addedUndo) {
          const undoKey = controlIdentityKey("toast-undo", { undo: answer.changeId });
          setAsyncFocus(...(staysPut ? [...extraTargets, undoKey] : [undoKey, ...extraTargets]), lastActionReturnFocus, "add-budget-btn");
        } else {
          setAsyncFocus(...extraTargets, lastActionReturnFocus, "add-budget-btn");
        }
      }
      render();
      if (focusStillHere && hasOwnLine) awaitedFocus = { key: controlIdentityKey("finished-undo", { undo: press.id }), from: captureFocus(root)?.key ?? null };
      if (state.page !== "notifications" && !isWatchingNotices()) void readCount();
      if (!isTold()) void loadOverview({ silent: true });
      return answer;
    }

    if (answer.kind === "refused") {
      const focusStillHere = isFocusStillAtPress(press.scopeKey);
      if (onRefused) {
        onRefused(answer.refused, press);
        if (focusStillHere && refusedFocus) {
          setAsyncFocus(...refusedFocus(answer.refused, press));
        }
        render();
      } else {
        showNotice({ text: answer.refused.message, isError: true });
      }
      void loadOverview({ silent: true });
      return answer;
    }

    if (answer.kind === "payload_too_large") {
      activePressFocus.delete(press.scopeKey);
      if (onLocalError) {
        onLocalError(answer.message, press);
        render();
      } else {
        showNotice({ text: answer.message, isError: true });
      }
      return answer;
    }

    activePressFocus.delete(press.scopeKey);
    if (answer.kind === "unauthenticated") {
      state.transport = { kind: "unauthenticated", code: answer.code, message: answer.message };
    }
    render();
    return answer;
  }

  async function startPress({ scopeKey, action, payload, label, summary, isUndo = false, undoTargetId = null, meta = null, onOk, okFocus, staysPut, onRefused, refusedFocus, onLocalError }) {
    if (!canSendChange() || hasOpenPress(scopeKey)) return { ok: false, kind: "blocked" };
    const origin = captureFocus(root);
    activePressFocus.set(scopeKey, origin ? { key: origin.key } : null);
    return broamStore.startPress({
      host,
      scopeKey,
      action,
      payload,
      label,
      summary,
      win,
      signal,
      isUndo,
      undoTargetId,
      meta,
      onSettled: (settled) => {
        lastSettledBySelf = settled.press;
        settlePressOutcome(settled, { onOk, okFocus, staysPut, onRefused, refusedFocus, onLocalError });
      },
    });
  }

  async function retryPress(scopeKey) {
    // Retrying an already-open press record is the one exception to the reachability guard,
    // because retrying the immutable record is how its outcome is discovered.
    if (!state.callerVerified || getPresses().some((p) => p.stage === "saving" || p.stage === "checking")) return { ok: false, kind: "blocked" };
    const origin = captureFocus(root);
    activePressFocus.set(scopeKey, origin ? { key: origin.key } : null);
    return broamStore.retryPress(scopeKey, host, {
      signal,
      onSettled: (settled) => {
        lastSettledBySelf = settled.press;
        settlePressOutcome(settled, {
          onRefused: (refused, press) => {
            const isConflict = refused.code === "division-changed";
            if (press.scopeKey === "shares" && state.draft) {
              state.draft.effect = null;
              state.draft.previewedKey = null;
              if (isConflict) {
                state.draft.conflictMessage = refused.message;
                state.draft.refusal = null;
                state.draft.rebasePending = true;
              } else {
                state.draft.refusal = refused;
              }
            } else if (press.scopeKey === "budget.add" && state.addForm) {
              state.addForm.effect = null;
              state.addForm.previewedKey = null;
              if (isConflict) {
                state.addForm.conflictMessage = refused.message;
                state.addForm.refusal = null;
                state.addForm.rebasePending = true;
              } else {
                state.addForm.refusal = refused;
              }
            } else if (press.scopeKey.startsWith("budget.edit:") && state.editForm) {
              state.editForm.effect = null;
              state.editForm.previewedKey = null;
              if (isConflict) {
                state.editForm.conflictMessage = refused.message;
                state.editForm.refusal = null;
                state.editForm.error = null;
                state.editForm.rebasePending = true;
              } else {
                state.editForm.refusal = refused;
                state.editForm.error = null;
              }
            } else if (/^(?:lends|borrows)-/u.test(press.scopeKey)) {
              state.detailError = { budgetId: press.scopeKey.slice(press.scopeKey.indexOf("-") + 1), message: refused.message };
            } else if (press.scopeKey.startsWith("ws-hold-") || press.scopeKey.startsWith("ws-rm-")) {
              const workspaceId = press.scopeKey.startsWith("ws-hold-")
                ? press.scopeKey.slice("ws-hold-".length)
                : press.scopeKey.slice("ws-rm-".length);
              state.envError = { workspaceId, message: refused.message };
            } else {
              showNotice({ text: refused.message, isError: true, renderNow: false });
            }
          },
        });
      },
    });
  }

  function dismissPress(scopeKey) {
    if (!state.callerVerified || !broamStore.dismissPress(scopeKey, host, signal)) return;
    setPendingFocus("add-budget-btn", "retry-overview-btn");
    render();
    void loadOverview({ silent: true });
  }

  async function saveDraft(expectedPayload = null) {
    const draft = state.draft;
    if (!canSaveDraft(draft)) return;

    const { changes, targets } = buildShareChanges(draft);
    const division = draft.effect.division ?? state.overview?.division;
    const poolId = draft.poolId;
    const returnKey = lastShareReturnFocus ?? (changes[0] ? shareControlFocusKey(changes[0].target, "bar", poolId) : "add-budget-btn");
    lastActionReturnFocus = returnKey;
    const provider = state.overview.providers.find((p) => p.pools.includes(poolId));
    const items = targets.map(({ target, share }) => `${targetName(division, target)} ${share === null ? "same as everywhere" : pct(share)}`);
    const label = andList(items) + (provider ? " on " + provider.name : "");
    draft.saveError = null;
    draft.conflictMessage = null;

    await startPress({
      scopeKey: "shares",
      action: "shares.save",
      payload: expectedPayload ?? { revision: revisionForPress(draft), changes },
      label,
      summary: label,
      onOk: () => {
        lastShareReturnFocus = null;
      },
      okFocus: () => [returnKey, "add-budget-btn"],
      onRefused: (refused) => {
        if (state.draft === draft) {
          draft.effect = null;
          draft.previewedKey = null;
          if (refused.code === "division-changed") {
            draft.conflictMessage = refused.message;
            draft.refusal = null;
            draft.rebasePending = true;
          } else {
            draft.conflictMessage = null;
            draft.refusal = refused;
          }
        }
      },
      refusedFocus: (refused) => [refused.limit ? "use-limit-btn" : returnKey, "cancel-shares-btn"],
      onLocalError: (message) => {
        if (state.draft === draft) draft.saveError = message;
      },
    });
  }

  /** `okFocus` names where the focus goes after it, before **Undo** when the person stays where they were (`staysPut`). */
  async function runAction({ key, action, payload, summary, afterSuccess, okFocus, staysPut }) {
    const label = typeof summary === "string" ? summary : action;
    await startPress({
      scopeKey: key,
      action,
      payload,
      label,
      summary,
      okFocus,
      staysPut,
      onOk: (result) => afterSuccess?.(result),
    });
  }

  async function runUndo(changeId) {
    if (!canSendChange()) return;
    const target = getUndos().find((entry) => entry.changeId === changeId);
    if (!target) return;
    const scopeKey = `undo:${target.changeId}`;
    if (hasOpenPress(scopeKey)) return;
    await startPress({
      scopeKey,
      action: "change.undo",
      payload: { undo: target.changeId },
      label: `Undo ${target.text}`,
      summary: "Undone.",
      isUndo: true,
      undoTargetId: target.changeId,
    });
  }

  const setPendingFocus = (...keys) => {
    pendingFocusKeys = keys.flat().filter(Boolean);
    pendingAllowFocusEntry = pendingFocusKeys.length > 0;
  };

  const setAsyncFocus = (...keys) => {
    pendingFocusKeys = keys.flat().filter(Boolean);
    pendingAllowFocusEntry = false;
  };

  const separateShares = createSeparateShares({ host, signal, state, render });
  const forms = createFormsController({ host, signal, win, state, clearDraft, canSendChange, getPress, hasOpenPress, startPress, revisionForPress, setPendingFocus, loadOverview, render });
  const ctx = {
    doc,
    win,
    root,
    reuseNode: nodeCache.reuseNode,
    shell,
    h,
    host,
    signal,
    state,
    getSessionId: () => broamStore.sessionId,
    registerActiveDrag,
    onDragStart: () => {
      state.keyDrag = null;
      state.barConflictMessage = null;
    },
    onKeyMove: (target, value, poolId, startShare, keyMeta = {}) => {
      const key = targetKey(target);
      const pressKey = keyMeta.pressKey ?? "";
      const pressCode = keyMeta.pressCode ?? "";
      if (keyMeta.repeat) {
        const alive =
          state.keyDrag &&
          state.keyDrag.sessionId === broamStore.sessionId &&
          state.keyDrag.key === key &&
          state.keyDrag.poolId === poolId &&
          state.keyDrag.pressKey === pressKey &&
          state.keyDrag.pressCode === pressCode;
        if (!alive) return;
      } else {
        state.keyDrag = {
          sessionId: broamStore.sessionId,
          key,
          target,
          poolId,
          startShare,
          pressKey,
          pressCode,
        };
      }
      if (keyMeta.moved === false) return;
      state.barConflictMessage = null;
      setDraftEntry(target, String(value), poolId, { immediate: true });
    },
    getPresses,
    getPress,
    hasOpenPress,
    getUndos,
    getEnforcementMode,
    isUnreachable,
    canSendChange,
    mutationsDisabled,
    isCurrent,
    setPendingFocus,
    render,
    loadOverview,
    dismissNotice: () => {
      clearNotice();
      render();
    },
    toggleUndoMore: (force) => {
      const next = typeof force === "boolean" ? force : !state.undoExpanded;
      state.undoExpanded = next;
      if (!next) {
        const newestUndo = getUndos()[0];
        setPendingFocus("toast-undo-more", newestUndo ? controlIdentityKey("toast-undo", { undo: newestUndo.changeId }) : null);
      }
      render();
    },
    copyCommand,
    setDraftEntry,
    startTypingShare,
    buildShareSavePayload,
    canSaveDraft,
    retryDraftPreview: () => scheduleDraftPreview(true),
    previewShareResets,
    saveDraft,
    clearDraft,
    ...forms,
    separateShares,
    navigate,
    toggleRow,
    loadRow,
    choose,
    openAddForm: (options) => choose(() => forms.openAddForm({
      ...options,
      ...(options.key.startsWith("finished:") ? { covers: coveredByEpic(state.overview, options.owner) } : {}),
    })),
    /** The form of a budget in the place of a limit by type of work, as the entry of `notifications` gives it. */
    openTypeForm: (limit) => choose(() => {
      const { division } = state.overview;
      forms.openAddForm({ key: `limit:${limit["work-type"]}`, ...formForLimit(limit, division), first: !state.overview["limits-set"] });
    }),
    /** The form for another share of each of a provider's allowances, in its open column. What was being changed above it goes. */
    openSeparateShares: (column, target = null) => {
      clearDraft({ restoreReturnFocus: false });
      separateShares.open(column, target);
      state.columns.set(column.id, true);
      setPendingFocus(target ? `split-${column.groups[0][0].id}` : `split-target-${column.id}`);
      render();
    },
    /** The form for the expected reset of a limit, in the open column of its provider. */
    openResetForm: ({ pool }) => {
      const provider = state.overview.providers.find(({ pools }) => pools.includes(pool));
      if (!provider) return;
      state.columns.set(provider.id, true);
      openResetForm(ctx, providerColumns(state.overview, state.overview.division, state).find(({ id }) => id === provider.id), pool);
    },
    openEditForm: ({ id }) => choose(() => {
      const budget = state.overview.division.budgets.find((b) => b.id === id);
      if (budget && state.rows.has(id)) forms.openEditForm(budget);
    }),
    startPress,
    revisionForPress,
    retryPress,
    dismissPress,
    runAction,
    runUndo,
  };

  function render() {
    if (activeDrag && (mutationsDisabled() || Boolean(state.addForm))) {
      cancelActiveDrag();
      state.drag = null;
    }
    if (state.undoExpanded && getUndos().length <= 1) {
      state.undoExpanded = false;
    }
    nodeCache.beginDraw();
    const savedFocus = captureFocus(root);
    const explicitFocus = pendingFocusKeys;
    const allowFocusEntry = pendingAllowFocusEntry;
    pendingFocusKeys = [];
    pendingAllowFocusEntry = false;

    const overview = state.overview;
    const title = nodeCache.reuseNode("page-title:" + state.page, () => h("h1", { class: "b-sr" }, PAGES[state.page]));
    const children = [title, renderNavigation(ctx), ...renderBanners(ctx)];
    if (state.choosing) {
      const { error, open } = state.choosing;
      children.push(h("div", { class: "b-line", role: error ? "alert" : "status" }, error || "Loading choices…",
        error ? reuseButton(doc, h, nodeCache.reuseNode, "retry-choices", { text: "Retry", onclick: () => choose(open) }) : null,
        reuseButton(doc, h, nodeCache.reuseNode, "cancel-choices", { text: "Cancel", onclick: () => {
          state.choosing.controller.abort();
          state.choosing = null;
          render();
        } })));
    }

    if (state.page === "reporting") {
      children.push(renderReporting(ctx));
    } else if (state.loading && !overview) {
      state.drawnOverviewRevision = null;
      state.drawnDivisionRevision = null;
      children.push(...(state.page === "notifications" || state.page === "environments" ? [renderListSkeleton(h)] : renderLoadingSkeleton(h)));
    } else if (overview && state.page !== "budgets") {
      state.drawnOverviewRevision = overview.revision;
      children.push(renderOtherPage(ctx));
    } else if (overview) {
      const baseDivision = overview.division;
      const form = state.addForm ?? state.editForm;
      const shownEffect = form ? form.effect ?? form.shown : state.splitForm?.effect ?? state.draft?.effect;
      const displayDivision = shownEffect?.division ?? baseDivision;
      state.drawnOverviewRevision = baseDivision.revision;
      state.drawnDivisionRevision = displayDivision.revision;
      const columns = providerColumns(overview, displayDivision, state);
      const firstRun = !overview["limits-set"] && baseDivision.budgets.every((b) => b.id === "unassigned");
      const showRows = !firstRun || (state.addForm && shownEffect);
      if (overview.environments === 0) {
        children.push(reuseButton(doc, h, nodeCache.reuseNode, "join", { text: "Join an environment", onclick: () => navigate("environments") }));
      } else {
        const addBtn = form ? null : reuseButton(doc, h, nodeCache.reuseNode, "add-budget-btn", {
          className: "b-btn b-end",
          iconName: "plus",
          text: "Add budget",
          disabled: mutationsDisabled(),
          onclick: () => ctx.openAddForm({ key: "new", first: firstRun }),
        });

        children.push(
          renderDivided(ctx, {
            baseDivision,
            displayDivision,
            freshBudgetId: state.addForm ? shownEffect?.budget ?? null : null,
            action: addBtn,
            columns,
            disableEditing: firstRun,
          }),
        );
        if (state.addForm && !state.addForm.key.startsWith("project:")) {
          children.push(renderAddBudget(ctx));
        }
        if (state.editForm) children.push(renderEditBudget(ctx));
      }

      const timeLabel = formatLongTime(overview.at);
      const heads = columns.map((column) => renderProviderHead(ctx, column, displayDivision));
      if (!showRows) {
        const pools = nodeCache.reuseNode("first-pools", () => h("div", { class: "b-pools" }));
        pools.style.setProperty("--cols", columns.length);
        patchChildren(pools, heads);
        const first = nodeCache.reuseNode("first", () => h("section", { class: "b-first" }, h("h2", null, "No budgets"), h("h3", null, "This week so far")));
        patchChildren(first, [first.children[0], first.children[1], pools]);
        children.push(first);
      } else {
        if (state.narrow) {
          const narrowRows = nodeCache.reuseNode("page-narrow-rows", () => h("ul", { class: "c-rows" }));
          patchChildren(narrowRows, renderRows(ctx, { baseDivision, displayDivision, columns }));
          const narrowPools =
            columns.length > 0
              ? nodeCache.reuseNode(
                  "page-narrow-pools",
                  () => h("div", { class: "b-pools" }),
                  (el) => {
                    el.setAttribute("style", `--cols:${columns.length}`);
                    patchChildren(el, heads);
                  },
                )
              : null;
          children.push(
            narrowPools,
            renderSection(h, {
              id: "budgets-list",
              title: "Budgets",
              reuseNode: nodeCache.reuseNode,
              action: nodeCache.reuseNode("page-narrow-time", () => h("span", { class: "b-dim" }), (el) => {
                if (el.textContent !== timeLabel) el.textContent = timeLabel;
              }),
              children: narrowRows,
            }),
          );
        } else {
          const colgroup = nodeCache.reuseNode("page-colgroup", () => h("colgroup"));
          const colSig = [state.wide, ...columns.map((c) => c.weight)].join("/");
          if (colgroup._sig !== colSig) {
            colgroup._sig = colSig;
            const total = columns.reduce((sum, c) => sum + c.weight, 0);
            // A fixed-layout table distributes mixed length/percentage calculations equally.
            const name = state.wide ? 15 : 18;
            const share = state.wide ? 5 : 8;
            const widths = [name, share, ...columns.map((c) => (100 - name - share) * c.weight / total)];
            patchChildren(colgroup, widths.map((width) => h("col", { style: `width:${width}%` })));
          }
          const cornerSpan = nodeCache.reuseNode(
            "section-head:budgets-desktop",
            () => h("span", { tabindex: "-1", "data-focus": "section-budgets-head" }),
            (el) => {
              if (el.textContent !== timeLabel) el.textContent = timeLabel;
            },
          );
          const cornerTd = nodeCache.reuseNode("page-corner-td", () => h("td", { class: "b-corner" }));
          patchChildren(cornerTd, [cornerSpan]);
          const shareHeadTh = nodeCache.reuseNode("page-share-head", () => h("th", { scope: "col", class: "b-share-head" }, "Share"));
          const poolHeadThs = columns.map((p, index) => {
            const th = nodeCache.reuseNode(`page-pool-head:${p.id}`, () => h("th", { scope: "col" }));
            patchChildren(th, [heads[index]]);
            return th;
          });
          const headTr = nodeCache.reuseNode("page-head-tr", () => h("tr"));
          patchChildren(headTr, [cornerTd, shareHeadTh, ...poolHeadThs]);
          const thead = nodeCache.reuseNode("page-thead", () => h("thead"));
          patchChildren(thead, [headTr]);

          const tbody = nodeCache.reuseNode("page-tbody", () => h("tbody"));
          patchChildren(tbody, renderRows(ctx, { baseDivision, displayDivision, columns }));

          const table = nodeCache.reuseNode("page-table", () => h("table", { class: "b-table" }));
          patchChildren(table, [colgroup, thead, tbody]);
          children.push(table);
        }

      }
      if (firstRun && overview.environments) {
        const row = state.rows.get("unassigned");
        children.push(renderProjects(ctx, row, true));
      }
      if (!firstRun) children.push(renderReady(ctx));
    }

    const toastsNode = renderToasts(ctx);
    if (toastsNode) children.push(toastsNode);

    patchChildren(shell, children);
    if (toastResizeObserver && observedToasts !== toastsNode) {
      if (observedToasts) toastResizeObserver.unobserve(observedToasts);
      observedToasts = toastsNode ?? null;
      if (observedToasts) toastResizeObserver.observe(observedToasts);
    } else {
      observedToasts = toastsNode ?? null;
    }
    syncToastClearance();
    nodeCache.prune();
    const focusedKey = restoreFocus(root, savedFocus, explicitFocus, { allowFocusEntry });
    // Whoever has gone elsewhere since stays there.
    if (awaitedFocus && (!savedFocus?.key || savedFocus.key !== awaitedFocus.from || focusByKey(root, awaitedFocus.key))) awaitedFocus = null;
    if (savedFocus?.key && focusedKey && focusedKey !== savedFocus.key) {
      // If an in-flight press's originating control disabled/vanished during the saving render,
      // track the resting control so completion knows whether the user stayed put or moved away.
      for (const entry of activePressFocus.values()) {
        if (entry?.key === savedFocus.key) entry.key = focusedKey;
      }
    }
  }

  let resizeObserver = null;
  let toastResizeObserver = null;
  let observedToasts = null;
  let lastToastClearance = 0;

  function syncToastClearance() {
    const toastsEl = observedToasts?.isConnected ? observedToasts : shell.querySelector(".b-toasts");
    let clearance = 0;
    if (toastsEl) {
      const rect = toastsEl.getBoundingClientRect();
      const vh = win?.innerHeight || doc.documentElement?.clientHeight || 0;
      if (rect.height > 0) {
        const fromBottom = vh > 0 ? vh - rect.top : rect.height + 16;
        clearance = Math.ceil(Math.max(rect.height + 24, fromBottom + 12));
      }
    }
    if (clearance !== lastToastClearance) {
      lastToastClearance = clearance;
      if (clearance > 0) shell.style.setProperty("--b-toast-clearance", `${clearance}px`);
      else shell.style.removeProperty("--b-toast-clearance");
    }
  }

  if (win && typeof win.ResizeObserver === "function") {
    resizeObserver = new win.ResizeObserver((entries) => {
      const width = entries[0]?.contentRect?.width;
      if (!width) return;
      const nextNarrow = width <= NARROW_BREAKPOINT;
      if (nextNarrow !== state.narrow || state.wide !== (width >= 1400)) {
        state.wide = width >= 1400;
        state.narrow = nextNarrow;
        render();
      } else {
        syncToastClearance();
      }
    });
    resizeObserver.observe(shell);
    toastResizeObserver = new win.ResizeObserver(() => syncToastClearance());
  }
  win?.addEventListener?.("resize", syncToastClearance);

  const unsubStore = broamStore.subscribe(signal, (reason, detail) => {
    if (signal?.aborted) return;
    if (reason === "press-settled" && detail?.press && detail.press === lastSettledBySelf) {
      lastSettledBySelf = null;
      return;
    }
    if (reason === "press" && detail && detail === lastSettledBySelf) {
      lastSettledBySelf = null;
      return;
    }
    if (reason === "press-settled" && detail?.press) {
      if (detail.press.scopeKey.startsWith("thread:")) {
        if (detail.ok && state.callerVerified) void loadOverview({ silent: true });
        return;
      }
      if (state.callerVerified || detail.kind === "unauthenticated") settlePressOutcome(detail);
      return;
    }
    if (reason === "notices") {
      const before = state.notificationCount;
      takeCount();
      if (state.page === "notifications" && currentLocation.path) takeNotices(detail);
      else if (state.notificationCount !== before && currentLocation.path) render();
      return;
    }
    if (reason === "session") {
      cancelActiveDrag();
      if (state.overview !== null || state.callerVerified || state.transport?.kind !== "unauthenticated") {
        nodeCache.clear();
      }
      overviewController?.abort();
      previewController?.abort();
      forms.dispose();
      separateShares.stop();
      clearReads();
      state.notificationCount = null;
      state.report = startReport();
      state.columns.clear();
      state.openEnvironments.clear();
      state.leaving = null;
      state.repairs = null;
      previewTimer = clearTimer(previewTimer);
      clearNotice();
      activePressFocus.clear();
      state.callerVerified = false;
      state.overview = null;
      state.drawnOverviewRevision = null;
      state.drawnDivisionRevision = null;
      state.drag = null;
      state.keyDrag = null;
      state.barConflictMessage = null;
      state.draft = null;
      state.detailError = null;
      state.envError = null;
      state.addForm = null;
      state.editForm = null;

      state.promoForm = null;
      state.resetForm = null;
      state.splitForm = null;
      separateShares.stop();
      state.readyForm = null;
      state.undoExpanded = false;
      if (detail?.callerChanged) {
        state.loading = true;
        render();
        void loadOverview();
        return;
      }
    }
    if (reason === "press" || reason === "undo" || reason === "session") {
      if (state.page === "budgets" && state.callerVerified && broamStore.overview) state.overview = withChoices(broamStore.overview, state);
      render();
    }
  });

  const onVisibilityChange = () => {
    if (signal?.aborted || !isPageVisible()) return;
    render();
    if (!currentLocation.path) void readCount(true);
    else if (!isTold()) void loadOverview({ silent: true });
  };
  doc.addEventListener("visibilitychange", onVisibilityChange);

  let ticks = 0;
  refreshInterval = setInterval(() => {
    if (signal?.aborted || !isPageVisible()) return;
    if (++ticks % 2 === 0 && state.page !== "notifications" && !isWatchingNotices()) void readCount();
    if (state.page === "budgets" || state.page === "environments" || (state.page === "notifications" && ticks % 2 === 0 && !isTold())) void loadOverview({ silent: true });
  }, REFRESH_INTERVAL_MS);

  const dispose = () => {
    cancelActiveDrag();
    unsubSettings();
    unsubStore();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    overviewController?.abort();
    previewController?.abort();
    forms.dispose();
      separateShares.stop();
    clearReads();
    countController?.abort();
    previewTimer = clearTimer(previewTimer);
    noticeTimer = clearTimer(noticeTimer);
    copyTimer = clearTimer(copyTimer);
    if (refreshInterval !== null) {
      clearInterval(refreshInterval);
      refreshInterval = null;
    }
    win?.removeEventListener?.("resize", syncToastClearance);
    resizeObserver?.disconnect();
    resizeObserver = null;
    toastResizeObserver?.disconnect();
    toastResizeObserver = null;
    observedToasts = null;
  };
  signal?.addEventListener("abort", dispose, { once: true });

  state.page = Object.hasOwn(PAGES, currentLocation.path) ? currentLocation.path : "budgets";
  if (currentLocation.search?.open) state.columns.set(currentLocation.search.open, true);
  render();
  if (isPageVisible()) {
    if (currentLocation.path) void loadOverview();
    if (state.page !== "notifications") void readCount(!currentLocation.path);
  }

  return {
    update: (next) => {
      if (next?.location) changePage(next.location);
      else if (state.transport) void loadOverview();
    },
    focus: () => {
      if (!focusByKey(root, "add-budget-btn", "open-settings-btn", "retry-overview-btn")) {
        shell.querySelector("button, input, select, [tabindex='0']")?.focus();
      }
    },
    dispose,
  };
}
