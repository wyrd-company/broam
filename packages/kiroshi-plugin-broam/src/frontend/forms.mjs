import { providerPools } from "./providers.mjs";
// Forms and inline share-change controls: Says bar, Divided bar section, AddBudget, and EditBudget,
// along with the add/edit form preview and save controller.
import { callBroam } from "./api.mjs";
import { renderBar, renderProviderTabs, renderStrip } from "./bar.mjs";
import { renderCovers } from "./covers.mjs";
import { controlIdentityKey, createIcon, patchChildren, patchWhenChanged, reuseButton, syncInputValue, syncSelectOptions } from "./dom.mjs";
import { kindOfCovers, nameOf, PLACES, renderFormSwitches, renderLastWeek, renderShareField, suggestedName, turnCovers, WORK_TYPES } from "./form-fields.mjs";
import { loweredLines } from "./old-limit.mjs";
import { andList, directCoverOwner, DIVISION_CHANGED_MESSAGE, parsePercentInput, payloadSignature, pct, poolNameById, rebaseField, reconcileChoiceField, renderEffectLines, sameShareState, sameTrimmed, shareFieldState, sourceKey, startingShareOf, targetKey, targetName } from "./format.mjs";

export const MAX_REVISION_SYNC = 2;

function availableSourcesMap(overview) {
  const byKey = new Map();
  for (const ws of overview?.workspaces ?? []) {
    const wsSrc = { kind: "workspace", workspace: ws.id };
    byKey.set(sourceKey(wsSrc), wsSrc);
    for (const proj of ws.projects ?? []) {
      const pSrc = { kind: "project", workspace: ws.id, project: proj.id };
      byKey.set(sourceKey(pSrc), pSrc);
    }
  }
  for (const tg of overview?.["thread-groups"] ?? []) {
    const tgSrc = { kind: "thread-group", "thread-group": tg.id };
    byKey.set(sourceKey(tgSrc), tgSrc);
  }
  for (const { "work-type": type } of overview?.["work-types"] ?? []) {
    const source = { kind: "work-type", "work-type": type };
    byKey.set(sourceKey(source), source);
  }
  return byKey;
}

/** What a new budget's share can be at most: what its product has beside its epics, or what Unassigned has. */
function roomFor(form, division) {
  // A planned epic has only its owner, which begins with its project. Without a budget there, its share comes from Unassigned.
  const productId = form.product || (form.owner?.includes("/") ? form.owner.split("/")[0] : null);
  const product = division.budgets.find((b) => b.id === productId);
  const unassigned = division.budgets.find((b) => b.id === "unassigned");
  return product ? product["share-beside-epics"] : unassigned?.share ?? 0;
}

/** What an epic can be a part of. A budget for types of work has no epics. */
const productsIn = (overview) => (overview?.division?.budgets ?? []).filter((b) => b.product === null && b.id !== "unassigned" && kindOfCovers(b.covers) === PLACES);

/** A new budget starts with this share, or with what is left when that is less. */
const FIRST_SHARE = 5;

/** Where a person goes on when nothing is covered yet: the search, or the first type of work. */
const coversFocus = (prefix, form) => (form.by === WORK_TYPES ? [`${prefix}-by-${WORK_TYPES}`] : [`${prefix}-search`]);

const isEpicForm = (form) => form.by === PLACES && Boolean(form.product || form.owner?.includes("/"));

export function createFormsController({ host, signal, state, clearDraft, canSendChange, hasOpenPress, startPress, revisionForPress, setPendingFocus, loadOverview, render }) {
  let addPreviewController = null;
  let addPreviewTimer = null;
  let editPreviewController = null;
  let editPreviewTimer = null;

  const clearAddTimer = () => {
    if (addPreviewTimer !== null) clearTimeout(addPreviewTimer);
    addPreviewTimer = null;
  };

  const clearEditTimer = () => {
    if (editPreviewTimer !== null) clearTimeout(editPreviewTimer);
    editPreviewTimer = null;
  };

  /** Everything that a form opens beside goes: the other form, a share that was being changed, and the one provider. */
  function beginForm() {
    addPreviewController?.abort();
    clearAddTimer();
    editPreviewController?.abort();
    clearEditTimer();
    Object.assign(state, { addForm: null, editForm: null, splitForm: null, selectedPoolId: null });
    clearDraft({ restoreReturnFocus: false });
  }

  function openAddForm({ key, name = "", product = null, owner = null, shareText = "", covers = [], exceptions = [], neverBorrows = false, lowered = [], first = false, plan = null }) {
    beginForm();
    const returnFocusKey = key.startsWith("project:") ? `add-proj-${key.slice("project:".length).replace("/", "-")}` : "add-budget-btn";
    state.addForm = {
      key,
      returnFocusKey,
      name,
      baseProduct: product ?? "",
      product,
      owner,
      shareText: String(shareText ?? ""),
      by: kindOfCovers(covers),
      lends: true,
      neverBorrows,
      lowered,
      reserveText: String(state.overview?.division?.reserve?.share ?? 10),
      exceptions: [...exceptions],
      covers: [...covers],
      query: "",
      first,
      plan,
      tried: false,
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
      error: null,
    };
    const form = state.addForm;
    if (form.shareText === "") form.shareText = String(Math.min(FIRST_SHARE, roomFor(form, state.overview.division)));
    setPendingFocus(owner || key.startsWith("project:") ? "af-share" : "af-name");
    scheduleAddPreview(true);
    render();
  }

  function rebaseAddForm(form, nextOverview) {
    const prevOverview = form.rowsOverview ?? nextOverview;
    const validSources = availableSourcesMap(nextOverview);
    let hadConflict = false;

    const nextCovers = [];
    for (const src of form.covers) {
      const k = sourceKey(src);
      if (!validSources.has(k)) continue;
      const prevOwner = directCoverOwner(prevOverview?.division, k);
      const nextOwner = directCoverOwner(nextOverview?.division, k);
      const res = rebaseField({ prevBase: prevOwner, nextBase: nextOwner, current: "__new__" });
      if (res.conflict) {
        hadConflict = true;
      } else {
        nextCovers.push(src);
      }
    }
    form.covers = nextCovers;

    const validPools = new Set((nextOverview?.division?.pools ?? []).map((p) => p.id));
    form.exceptions = form.exceptions.filter((ex) => validPools.has(ex.pool));

    if (!form.owner) {
      const productIds = productsIn(nextOverview).map((b) => b.id);
      const prodRes = reconcileChoiceField({
        current: form.product ?? "",
        saved: form.baseProduct ?? "",
        validValues: productIds,
        allowEmpty: true,
      });
      if (prodRes.conflict) {
        form.product = prodRes.value || null;
        hadConflict = true;
      }
    }

    if (form.first) {
      const prevBase = startingShareOf(prevOverview?.division, { kind: "reserve" }, null);
      const nextBase = startingShareOf(nextOverview?.division, { kind: "reserve" }, null);
      const current = shareFieldState(prevBase, { text: form.reserveText, clear: false }, null);
      const res = rebaseField({ prevBase, nextBase, current, same: sameShareState });
      if (!sameShareState(prevBase, nextBase)) {
        form.reserveText = nextBase.exists && nextBase.share !== null ? String(nextBase.share) : "";
        if (res.conflict) hadConflict = true;
      }
    }

    if (hadConflict) form.conflictMessage = DIVISION_CHANGED_MESSAGE;
    form.rowsOverview = nextOverview;
    form.rowsRevision = nextOverview?.division?.revision ?? null;
  }

  function reconcileAddSelectOnOverview(nextOverview) {
    const form = state.addForm;
    if (!form || form.owner) return false;
    const productIds = productsIn(nextOverview).map((b) => b.id);
    const prodRes = reconcileChoiceField({
      current: form.product ?? "",
      saved: form.baseProduct ?? "",
      validValues: productIds,
      allowEmpty: true,
    });
    if (!prodRes.conflict) return false;
    form.product = prodRes.value || null;
    form.conflictMessage = DIVISION_CHANGED_MESSAGE;
    form.effect = null;
    form.previewedKey = null;
    scheduleAddPreview(true, { keepConflict: true, resetSync: true });
    return true;
  }

  function closeAddForm() {
    addPreviewController?.abort();
    clearAddTimer();
    const returnKey = state.addForm?.returnFocusKey ?? "add-budget-btn";
    state.addForm = null;
    setPendingFocus(returnKey, "add-budget-btn");
    render();
  }

  function buildNewBudgetPayload(form) {
    const shareParsed = parsePercentInput(form.shareText);
    if (!shareParsed.ok) return { ok: false, shareError: shareParsed.message };
    const payload = {
      name: nameOf(form, state.overview) || "New budget",
      product: form.owner ? null : form.product || null,
      ...(form.owner ? { owner: form.owner } : {}),
      share: shareParsed.value,
      ...(form.exceptions.length ? { exceptions: form.exceptions } : {}),
      covers: form.covers,
      ...(form.lends ? {} : { lends: false }),
      ...(form.neverBorrows ? { "never-borrows": true } : {}),
    };
    if (form.first) {
      const reserveParsed = parsePercentInput(form.reserveText);
      if (!reserveParsed.ok) return { ok: false, reserveError: reserveParsed.message };
      payload.reserve = reserveParsed.value;
    }
    return { ok: true, budget: payload };
  }

  function scheduleAddPreview(immediate = false, { keepConflict = false, resetSync = true, keepShown = false } = {}) {
    const form = state.addForm;
    if (!form) return;
    // While the slider moves, the bar and the table stay with the last preview, all of it, until the next one is there.
    form.shown = keepShown ? form.effect ?? form.shown : null;
    addPreviewController?.abort();
    clearAddTimer();
    if (resetSync) form.syncAttempts = 0;
    if (!keepConflict) form.conflictMessage = null;
    rebaseAddForm(form, state.overview);
    form.error = null;
    form.previewError = null;
    form.previewedKey = null;
    form.rebasePending = false;
    // Clear stale preview immediately so bar and table always show all of a preview or none of it.
    form.effect = null;

    if (form.shareText.trim() === "") {
      form.previewing = false;
      form.refusal = null;
      render();
      return;
    }

    const built = buildNewBudgetPayload(form);
    if (!built.ok) {
      form.previewing = false;
      form.refusal = null;
      render();
      return;
    }

    const sig = payloadSignature({ budget: built.budget });
    const requestedRevision = form.rowsRevision;
    const run = async () => {
      const controller = new AbortController();
      addPreviewController = controller;
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      form.previewing = true;
      form.refusal = null;
      form.previewError = null;
      render();
      const answer = await callBroam(host, "budget.preview", { budget: built.budget }, { signal: combined, viewSignal: signal });
      if (signal?.aborted || controller.signal.aborted || state.addForm !== form || answer.kind === "session_changed") return;
      if (answer.ok) {
        if (requestedRevision !== null && answer.result.division.revision !== requestedRevision) {
          form.effect = null;
          form.previewedKey = null;
          if (form.syncAttempts < MAX_REVISION_SYNC) {
            form.syncAttempts += 1;
            form.rebasePending = true;
            form.previewing = true;
            render();
            void loadOverview({ silent: true });
            return;
          }
          form.previewing = false;
          form.previewError = "The division of the week changed since you saw it.";
          render();
          return;
        }
        form.syncAttempts = 0;
        form.previewing = false;
        form.effect = answer.result;
        form.previewedKey = sig;
        form.previewError = null;
        form.refusal = null;
      } else if (answer.kind === "refused") {
        form.effect = null;
        form.previewedKey = null;
        if (answer.refused.code === "not-found" && form.syncAttempts < 1) {
          form.syncAttempts += 1;
          form.rebasePending = true;
          form.previewing = true;
          render();
          void loadOverview({ silent: true });
          return;
        }
        form.previewing = false;
        form.refusal = answer.refused;
      } else if (answer.kind !== "cancelled") {
        form.previewing = false;
        form.effect = null;
        form.previewedKey = null;
        form.previewError = answer.message;
      } else {
        form.previewing = false;
      }
      render();
    };

    if (immediate) void run();
    else {
      form.previewing = true;
      render();
      addPreviewTimer = setTimeout(() => void run(), 150);
    }
  }

  function canSubmitAddForm(form = state.addForm) {
    if (!canSendChange() || !form || hasOpenPress("budget.add") || form.previewing || form.refusal || !form.effect) return false;
    if (form.rowsRevision === null || form.effect.division.revision !== form.rowsRevision) return false;
    if (!nameOf(form, state.overview)) return false;
    if (!isEpicForm(form) && form.covers.length === 0) return false;
    const built = buildNewBudgetPayload(form);
    if (!built.ok) return false;
    return form.previewedKey === payloadSignature({ budget: built.budget });
  }

  function buildAddSubmitPayload(form = state.addForm) {
    if (!form) return null;
    const built = buildNewBudgetPayload(form);
    if (!built.ok) return null;
    return { revision: revisionForPress(form), budget: built.budget };
  }

  async function submitAddForm(expectedPayload = null) {
    const form = state.addForm;
    if (!canSendChange() || !form || hasOpenPress("budget.add")) return;
    form.tried = true;
    const built = buildNewBudgetPayload(form);
    if (!built.ok || form.refusal) {
      setPendingFocus(built.reserveError ? "af-res" : form.refusal?.code === "budget-exists" ? "af-name" : "af-share");
      render();
      return;
    }
    if (!isEpicForm(form) && form.covers.length === 0) {
      setPendingFocus(...coversFocus("add-cov", form));
      render();
      return;
    }
    if (!nameOf(form, state.overview)) {
      setPendingFocus("af-name");
      render();
      return;
    }
    if (!canSubmitAddForm(form)) {
      if (form.previewError) setPendingFocus("retry-add-preview-btn");
      render();
      return;
    }

    form.error = null;
    form.conflictMessage = null;
    const payload = expectedPayload ?? { revision: revisionForPress(form), budget: built.budget };
    const addedName = payload.budget.name;
    const addedShare = payload.budget.share;
    await startPress({
      scopeKey: "budget.add",
      action: "budget.add",
      payload,
      label: `Add ${addedName}`,
      summary: `${addedName} added, ${pct(addedShare)}`,
      okFocus: (result) => [`twist-${result.budget}`],
      onRefused: (refused) => {
        if (state.addForm === form) {
          form.effect = null;
          form.previewedKey = null;
          if (refused.code === "division-changed") {
            form.conflictMessage = refused.message;
            form.refusal = null;
            form.rebasePending = true;
          } else {
            form.conflictMessage = null;
            form.refusal = refused;
          }
        }
      },
      onLocalError: (message) => {
        if (state.addForm === form) form.error = message;
      },
    });
  }

  function hasEditChanges(form, overview) {
    const budget = overview?.division?.budgets?.find((b) => b.id === form.budgetId);
    if (!budget) return false;
    if (!sameTrimmed(form.name, budget.name)) return true;
    const baseKeys = new Set((budget.covers ?? []).map(sourceKey));
    const nextKeys = new Set((form.covers ?? []).map(sourceKey));
    if (baseKeys.size !== nextKeys.size) return true;
    for (const k of baseKeys) if (!nextKeys.has(k)) return true;
    return Object.keys(changedFields(form, budget)).length > 0;
  }

  /** The share and the switches that the person changed. What stays as it is, is not sent, so that somebody else's change of it holds. */
  function changedFields(form, budget) {
    const share = parsePercentInput(form.shareText);
    return {
      ...(share.ok && share.value !== budget.share ? { share: share.value } : {}),
      ...(form.lends === budget.lends ? {} : { lends: form.lends }),
      ...(form.neverBorrows === budget["never-borrows"] ? {} : { "never-borrows": form.neverBorrows }),
    };
  }

  function rebaseEditForm(form, nextOverview) {
    const prevOverview = form.rowsOverview ?? nextOverview;
    const prevBudget = prevOverview?.division?.budgets?.find((b) => b.id === form.budgetId);
    const nextBudget = nextOverview?.division?.budgets?.find((b) => b.id === form.budgetId);
    if (!nextBudget) {
      form.rowsOverview = nextOverview;
      form.rowsRevision = nextOverview?.division?.revision ?? null;
      return;
    }

    let hadConflict = false;
    const nameRes = rebaseField({
      prevBase: prevBudget?.name ?? nextBudget.name,
      nextBase: nextBudget.name,
      current: form.name,
      same: sameTrimmed,
    });
    form.name = nameRes.value;
    if (nameRes.conflict) hadConflict = true;
    for (const [field, key, show] of [["shareText", "share", String], ["lends", "lends", Boolean], ["neverBorrows", "never-borrows", Boolean]]) {
      const res = rebaseField({ prevBase: show((prevBudget ?? nextBudget)[key]), nextBase: show(nextBudget[key]), current: form[field] });
      form[field] = res.value;
      if (res.conflict) hadConflict = true;
    }

    const sourcesByKey = availableSourcesMap(nextOverview);
    for (const src of nextBudget.covers ?? []) {
      const k = sourceKey(src);
      if (!sourcesByKey.has(k)) sourcesByKey.set(k, src);
    }
    const currentKeys = new Set((form.covers ?? []).map(sourceKey));
    const nextCovers = [];
    for (const [k, src] of sourcesByKey.entries()) {
      const prevOwner = directCoverOwner(prevOverview?.division, k);
      const nextOwner = directCoverOwner(nextOverview?.division, k);
      const isTicked = currentKeys.has(k);
      const currentOwner = isTicked
        ? prevOwner === form.budgetId
          ? prevOwner
          : form.budgetId
        : prevOwner === form.budgetId
          ? null
          : prevOwner;
      const res = rebaseField({ prevBase: prevOwner, nextBase: nextOwner, current: currentOwner });
      if (res.conflict) hadConflict = true;
      if (res.value === form.budgetId && (src.kind === "work-type") === (form.by === WORK_TYPES)) nextCovers.push(src);
    }
    form.covers = nextCovers;

    if (hadConflict) form.conflictMessage = DIVISION_CHANGED_MESSAGE;
    form.rowsOverview = nextOverview;
    form.rowsRevision = nextOverview?.division?.revision ?? null;
  }

  function buildEditBudgetPayload(form, overview) {
    const budget = overview?.division?.budgets?.find((b) => b.id === form.budgetId);
    return {
      budget: form.budgetId,
      name: form.name.trim() || budget?.name || "",
      covers: form.covers,
      ...(budget ? changedFields(form, budget) : {}),
    };
  }

  function toggleEditCover(source) {
    const form = state.editForm;
    if (!form) return;
    const k = sourceKey(source);
    if (form.covers.some((s) => sourceKey(s) === k)) {
      form.covers = form.covers.filter((s) => sourceKey(s) !== k);
    } else {
      form.covers = [...form.covers, source];
    }
    scheduleEditPreview(true);
  }

  function openEditForm(budget) {
    beginForm();
    state.editForm = {
      budgetId: budget.id,
      name: budget.name,
      covers: [...(budget.covers ?? [])],
      by: kindOfCovers(budget.covers),
      shareText: String(budget.share),
      lends: budget.lends,
      neverBorrows: budget["never-borrows"],
      rowsOverview: state.overview,
      rowsRevision: state.overview?.division?.revision ?? null,
      syncAttempts: 0,
      query: "",
      tried: false,
      previewing: false,
      effect: null,
      previewedKey: null,
      previewError: null,
      refusal: null,
      conflictMessage: null,
      rebasePending: false,
      error: null,
    };
    setPendingFocus(`ef-name-${budget.id}`);
    scheduleEditPreview(true);
    render();
  }

  function closeEditForm(budgetId) {
    editPreviewController?.abort();
    clearEditTimer();
    const targetId = budgetId ?? state.editForm?.budgetId ?? null;
    state.editForm = null;
    if (targetId) setPendingFocus(`edit-btn-${targetId}`, `twist-${targetId}`);
    render();
  }

  function scheduleEditPreview(immediate = false, { keepConflict = false, resetSync = true, keepShown = false } = {}) {
    const form = state.editForm;
    if (!form) return;
    form.shown = keepShown ? form.effect ?? form.shown : null;
    editPreviewController?.abort();
    clearEditTimer();
    if (resetSync) form.syncAttempts = 0;
    if (!keepConflict) form.conflictMessage = null;
    rebaseEditForm(form, state.overview);
    const baseOverview = form.rowsOverview;
    const budget = baseOverview?.division?.budgets.find((b) => b.id === form.budgetId);
    form.error = null;
    form.previewError = null;
    form.previewedKey = null;
    form.rebasePending = false;
    // Clear stale preview immediately so bar and table always show all of a preview or none of it.
    form.effect = null;

    if (!budget) {
      form.previewing = false;
      form.refusal = null;
      render();
      return;
    }

    const built = buildEditBudgetPayload(form, baseOverview);
    if (!built.name || !parsePercentInput(form.shareText).ok) {
      form.previewing = false;
      form.refusal = null;
      render();
      return;
    }

    const sig = payloadSignature(built);
    const requestedRevision = form.rowsRevision;
    const run = async () => {
      const controller = new AbortController();
      editPreviewController = controller;
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      form.previewing = true;
      form.refusal = null;
      form.previewError = null;
      render();
      const answer = await callBroam(host, "budget.preview", built, { signal: combined, viewSignal: signal });
      if (signal?.aborted || controller.signal.aborted || state.editForm !== form || answer.kind === "session_changed") return;
      if (answer.ok) {
        if (requestedRevision !== null && answer.result.division.revision !== requestedRevision) {
          form.effect = null;
          form.previewedKey = null;
          if (form.syncAttempts < MAX_REVISION_SYNC) {
            form.syncAttempts += 1;
            form.rebasePending = true;
            form.previewing = true;
            render();
            void loadOverview({ silent: true });
            return;
          }
          form.previewing = false;
          form.previewError = "The division of the week changed since you saw it.";
          render();
          return;
        }
        form.syncAttempts = 0;
        form.previewing = false;
        form.effect = answer.result;
        form.previewedKey = sig;
        form.previewError = null;
        form.refusal = null;
      } else if (answer.kind === "refused") {
        form.effect = null;
        form.previewedKey = null;
        if (answer.refused.code === "not-found" && form.syncAttempts < 1) {
          form.syncAttempts += 1;
          form.rebasePending = true;
          form.previewing = true;
          render();
          void loadOverview({ silent: true });
          return;
        }
        form.previewing = false;
        form.refusal = answer.refused;
      } else if (answer.kind !== "cancelled") {
        form.previewing = false;
        form.effect = null;
        form.previewedKey = null;
        form.previewError = answer.message;
      } else {
        form.previewing = false;
      }
      render();
    };

    if (immediate) void run();
    else {
      form.previewing = true;
      render();
      editPreviewTimer = setTimeout(() => void run(), 150);
    }
  }

  function canSubmitEditForm(form = state.editForm) {
    if (!canSendChange() || !form || form.previewing || form.refusal || !form.effect) return false;
    if (form.rowsRevision === null || form.effect.division.revision !== form.rowsRevision) return false;
    const baseOverview = form.rowsOverview ?? state.overview;
    const budget = baseOverview?.division?.budgets.find((b) => b.id === form.budgetId);
    if (!budget || hasOpenPress(`budget.edit:${budget.id}`)) return false;
    const isEpic = Boolean(budget.product || budget.id.includes("/"));
    if (!form.name.trim() || !parsePercentInput(form.shareText).ok) return false;
    const covers = form.covers;
    if (!isEpic && covers.length === 0) return false;
    if (!hasEditChanges(form, baseOverview)) return false;
    const built = buildEditBudgetPayload(form, baseOverview);
    return form.previewedKey === payloadSignature(built);
  }

  function buildEditSubmitPayload(form = state.editForm) {
    if (!form) return null;
    const baseOverview = form.rowsOverview ?? state.overview;
    const budget = baseOverview?.division?.budgets.find((b) => b.id === form.budgetId);
    if (!budget) return null;
    return { revision: revisionForPress(form), ...buildEditBudgetPayload(form, baseOverview), name: form.name.trim() };
  }

  async function submitEditForm(expectedPayload = null) {
    const form = state.editForm;
    const baseOverview = form?.rowsOverview ?? state.overview;
    const budget = baseOverview?.division?.budgets.find((b) => b.id === form?.budgetId);
    const scopeKey = budget ? `budget.edit:${budget.id}` : null;
    if (!canSendChange() || !form || !budget || !scopeKey || hasOpenPress(scopeKey)) return;
    form.tried = true;
    const isEpic = Boolean(budget.product || budget.id.includes("/"));
    if (!form.name.trim()) {
      setPendingFocus(`ef-name-${budget.id}`);
      render();
      return;
    }
    if (!parsePercentInput(form.shareText).ok || form.refusal?.limit) {
      setPendingFocus(`ef-share-${budget.id}`);
      render();
      return;
    }
    if (!isEpic && form.covers.length === 0) {
      setPendingFocus(...coversFocus(`edit-${budget.id}`, form));
      render();
      return;
    }
    if (!canSubmitEditForm(form)) {
      if (form.previewError) setPendingFocus(`retry-edit-preview-btn-${budget.id}`);
      render();
      return;
    }

    form.error = null;
    form.conflictMessage = null;
    const payload = expectedPayload ?? buildEditSubmitPayload(form);
    const savedName = payload.name;
    await startPress({
      scopeKey,
      action: "budget.edit",
      payload,
      label: `Save ${savedName}`,
      summary: `${savedName} saved`,
      okFocus: () => [`edit-btn-${budget.id}`],
      onRefused: (refused) => {
        if (state.editForm === form) {
          form.effect = null;
          form.previewedKey = null;
          if (refused.code === "division-changed") {
            form.conflictMessage = refused.message;
            form.refusal = null;
            form.error = null;
            form.rebasePending = true;
          } else {
            form.conflictMessage = null;
            form.refusal = refused;
            form.error = null;
          }
        }
      },
      onLocalError: (message) => {
        if (state.editForm === form) form.error = message;
      },
    });
  }

  function dispose() {
    addPreviewController?.abort();
    clearAddTimer();
    editPreviewController?.abort();
    clearEditTimer();
  }

  return {
    openAddForm,
    closeAddForm,
    reconcileAddSelectOnOverview,
    scheduleAddPreview,
    buildAddSubmitPayload,
    canSubmitAddForm,
    submitAddForm,
    openEditForm,
    closeEditForm,
    toggleEditCover,
    scheduleEditPreview,
    buildEditSubmitPayload,
    canSubmitEditForm,
    submitEditForm,
    dispose,
  };
}

export function renderSays(ctx, { baseDivision, hint = null, target = null, extra = null }) {
  const { doc, h, reuseNode, state, getPress, mutationsDisabled, setDraftEntry, buildShareSavePayload, canSaveDraft, retryDraftPreview, previewShareResets, saveDraft, clearDraft, revisionForPress } = ctx;
  const draft = state.draft;
  const sharePress = getPress("shares");
  const shareBusy = sharePress?.stage === "saving" || sharePress?.stage === "checking";
  const poolId = draft ? draft.poolId : state.selectedPoolId;
  const hasChanges = Boolean(draft && draft.entries.size > 0);
  const saysScope = target ? targetKey(target) : "bar";

  const canResetTarget = target && poolId && providerPools(baseDivision, poolId).some((id) =>
    startingShareOf(baseDivision, target, id).differs);

  const commonShareText = (() => {
    if (!target) return "";
    if (target.kind === "reserve") return pct(baseDivision.reserve.share);
    const b = baseDivision.budgets.find((x) => x.id === target.budget);
    return b ? pct(b.share) : "";
  })();

  const resetOne = () => {
    if (!target || !poolId) return;
    previewShareResets([target], poolId);
  };

  const saysEl = reuseNode(`says:${saysScope}`, () => h("div", { class: "d-says" }));

  if (!hasChanges) {
    let actsNode = extra;
    if (target) {
      actsNode = reuseNode(`says-acts:${saysScope}`, () => h("div", { class: "b-acts" }));
      patchChildren(actsNode, [
        canResetTarget
          ? reuseButton(doc, h, reuseNode, `says-reset-one:${saysScope}`, {
              focusId: null,
              iconName: "undo-2",
              text: `Same as everywhere, ${commonShareText}`,
              disabled: mutationsDisabled(),
              onclick: resetOne,
            })
          : null,
        reuseButton(doc, h, reuseNode, "cancel-shares-btn", {
          className: "b-btn b-ghost",
          text: "Cancel",
          onclick: clearDraft,
        }),
      ]);
    }
    const conflictText = draft?.conflictMessage || (!target ? state.barConflictMessage : null);
    const conflictEl = conflictText
      ? reuseNode(`says-conflict:${saysScope}`, () => h("p", { class: "b-error", role: "alert" }), (el) => {
          if (el.textContent !== conflictText) el.textContent = conflictText;
        })
      : null;
    const hintEl = hint
      ? reuseNode(`says-hint:${saysScope}`, () => h("p", { class: "b-dim" }), (el) => {
          if (el.textContent !== hint) el.textContent = hint;
        })
      : null;
    patchChildren(saysEl, [conflictEl, hintEl, actsNode]);
    return saysEl;
  }

  const activeDivision = draft.effect?.division ?? baseDivision;
  const lines = [];

  if (draft.conflictMessage) {
    lines.push(h("p", { class: "b-error", role: "alert" }, draft.conflictMessage));
  }

  if (draft.parseErrors.size > 0) {
    for (const [key, message] of draft.parseErrors.entries()) {
      const entry = draft.entries.get(key);
      lines.push(h("p", { class: "b-error" }, h("b", null, `${targetName(baseDivision, entry.target)}: `), message));
    }
  } else if (draft.refusal) {
    lines.push(h("p", { class: "b-error" }, draft.refusal.message));
  } else if (draft.effect) {
    const changes = draft.effect.changes ?? [];
    const effectExtras = renderEffectLines({ h, division: activeDivision, effect: draft.effect, primaryTargetKey: changes.length === 1 ? targetKey(changes[0].target) : null });
    changes.forEach((ch, idx) => {
      const name = targetName(activeDivision, ch.target);
      const where = ch.pool ? ` on ${poolNameById(activeDivision, ch.pool)}` : "";
      const leftText = idx === changes.length - 1 && ch.left ? `${pct(ch.left.share)} left in ${ch.left.budget.name}${where}.` : null;
      lines.push(
        h(
          "p",
          null,
          h("b", null, `${name}${where}`),
          " ",
          h("span", { class: "b-num" }, ch.from !== null ? pct(ch.from) : "–", " ", h("span", { "aria-hidden": "true" }, "→"), h("span", { class: "b-sr" }, "to"), " ", h("b", null, ch.to !== null ? pct(ch.to) : "none")),
          ". ",
          idx === changes.length - 1 ? effectExtras : null,
          leftText,
        ),
      );
    });
  } else if (draft.previewing) {
    lines.push(h("p", { class: "b-dim b-line" }, createIcon(doc, "loader-circle", "spin"), "Checking…"));
  }

  if (sharePress?.stage === "checking") {
    lines.push(h("p", { class: "b-dim b-line" }, createIcon(doc, "loader-circle", "spin"), "Checking whether the change was saved…"));
  } else if (draft.previewError) {
    lines.push(h("p", { class: "b-error", role: "alert" }, draft.previewError));
  } else if (draft.saveError) {
    lines.push(h("p", { class: "b-error", role: "alert" }, draft.saveError));
  }

  const limit = draft.refusal?.limit;
  const builtSave = buildShareSavePayload(draft);
  const saveReady = canSaveDraft(draft) && Boolean(builtSave);
  const saveKeyPayload = saveReady ? builtSave : { disabled: true, revision: revisionForPress(draft), changes: builtSave?.changes ?? [] };
  const saveKey = controlIdentityKey("save-shares", saveKeyPayload);

  const primaryBtn = limit
    ? reuseButton(doc, h, reuseNode, "use-limit-btn", {
        className: "b-btn b-primary",
        text: `Use ${pct(limit.share)}`,
        onclick: () => setDraftEntry(limit.target, String(limit.share), poolId, { immediate: true }),
      })
    : draft.previewError
      ? reuseButton(doc, h, reuseNode, "retry-shares-preview-btn", {
          className: "b-btn b-primary",
          disabled: Boolean(sharePress) || draft.previewing,
          iconName: "refresh-cw",
          text: "Retry preview",
          onclick: () => retryDraftPreview(),
        })
      : reuseButton(doc, h, reuseNode, saveKey, {
          className: "b-btn b-primary",
          attrs: { "data-action": "save-shares" },
          disabled: !saveReady,
          iconName: shareBusy ? "loader-circle" : null,
          iconCls: shareBusy ? "spin" : "",
          text: sharePress?.stage === "checking" ? "Checking…" : sharePress?.stage === "saving" ? "Saving…" : "Save",
          onclick: () => void saveDraft(builtSave),
        });

  const cancelBtn = reuseButton(doc, h, reuseNode, "cancel-shares-btn", {
    className: "b-btn b-ghost",
    disabled: shareBusy,
    text: "Cancel",
    onclick: clearDraft,
  });

  const linesSig = JSON.stringify([
    draft.conflictMessage,
    [...draft.parseErrors.entries()],
    draft.refusal?.message ?? null,
    draft.effect ?? null,
    draft.previewing,
    sharePress?.stage ?? null,
    draft.previewError,
    draft.saveError,
  ]);
  const linesEl = patchWhenChanged(
    reuseNode(`says-lines:${saysScope}`, () => h("div", { class: "d-lines", role: "status", "aria-live": "polite" })),
    linesSig,
    () => lines,
  );

  const actsEl = reuseNode(`says-acts:${saysScope}`, () => h("div", { class: "b-acts" }));
  patchChildren(actsEl, [
    primaryBtn,
    canResetTarget
      ? reuseButton(doc, h, reuseNode, `says-reset-one:${saysScope}`, {
          focusId: null,
          iconName: "undo-2",
          text: "Same shares as every provider",
          disabled: mutationsDisabled() || Boolean(sharePress),
          onclick: resetOne,
        })
      : null,
    cancelBtn,
  ]);

  patchChildren(saysEl, [linesEl, actsEl]);
  return saysEl;
}

export function renderDivided(ctx, { baseDivision, displayDivision, columns, freshBudgetId = null, action = null, disableEditing = false }) {
  const { doc, h, root, reuseNode, shell, signal, state, getSessionId, registerActiveDrag, onDragStart, onKeyMove, isUnreachable, mutationsDisabled, setPendingFocus, setDraftEntry, startTypingShare, previewShareResets, saveDraft, clearDraft, render } = ctx;
  const poolId = state.draft ? state.draft.poolId : state.selectedPoolId;
  const hasNamedBudgets = baseDivision.budgets.some((b) => b.id !== "unassigned");
  const ids = providerPools(baseDivision, poolId);
  const differingTargets = poolId
    ? [
        ...(baseDivision.reserve.pools.some((rp) => ids.includes(rp.pool) && rp.differs) ? [{ kind: "reserve" }] : []),
        ...baseDivision.budgets.filter((b) => b.id !== "unassigned" && b.pools.some((bp) => ids.includes(bp.pool) && bp.differs)).map((b) => ({ kind: "budget", budget: b.id })),
      ]
    : [];

  const resetPool = () => {
    if (!poolId || differingTargets.length === 0) return;
    previewShareResets(differingTargets, poolId);
  };

  const texts = {};
  const badKeys = [];
  if (state.draft) {
    for (const [k, entry] of state.draft.entries.entries()) texts[k] = entry.text;
    if (state.draft.typing?.text !== undefined) texts[state.draft.typing.key] = state.draft.typing.text;
    for (const k of state.draft.parseErrors.keys()) badKeys.push(k);
    if (state.draft.refusal?.limit?.target) badKeys.push(targetKey(state.draft.refusal.limit.target));
  }

  const head = reuseNode("section-head:shares", () => h("h2", { id: "divide-t", tabindex: "-1", "data-focus": "section-shares-head" }, "Shares"));
  const header = reuseNode("section-header:shares", () => h("header"));
  patchChildren(header, [
    head,
    hasNamedBudgets && !state.loading
      ? renderProviderTabs({
          doc,
          h,
          reuseNode,
          division: baseDivision,
          columns,
          selectedPoolId: poolId,
          onSelect: (nextPoolId) => {
            state.selectedPoolId = nextPoolId;
            clearDraft();
          },
        })
      : null,
    action,
  ]);

  const barNode = state.loading
    ? h("i", { class: "b-skel", style: "block-size:76px" })
    : renderBar({
        doc,
        h,
        root,
        reuseNode,
        shell,
        signal,
        sessionId: getSessionId(),
        baseDivision,
        division: displayDivision,
        poolId,
        columns,
        vertical: state.narrow,
        typing: state.draft?.typing ?? null,
        texts,
        badKeys,
        disabled: mutationsDisabled() || disableEditing || Boolean(state.addForm || state.editForm),
        freshBudgetId,
        formBudgetId: state.editForm?.budgetId ?? freshBudgetId,
        dragState: state.drag,
        registerActiveDrag,
        onDragStart,
        onDragLive: (nextDrag) => {
          state.drag = nextDrag;
          render();
        },
        onDragCancel: (focusKey) => {
          state.drag = null;
          if (focusKey) setPendingFocus(focusKey);
          render();
        },
        onDragCommit: (target, value, targetPoolId) => {
          setDraftEntry(target, String(value), targetPoolId, { immediate: true });
        },
        onKeyMove,
        onType: (target, at, targetPoolId) => startTypingShare(target, at, targetPoolId),
        onText: (target, text, targetPoolId) => setDraftEntry(target, text, targetPoolId),
        onSave: () => void saveDraft(),
        onCancel: clearDraft,
        onSeparate: (target, column) => ctx.openSeparateShares(column, target),
      });

  const saysNode =
    !state.loading && (!isUnreachable() || Boolean(state.draft)) && !state.addForm && !state.editForm && hasNamedBudgets && state.draft?.typing?.at !== "row"
      ? renderSays(ctx, {
          baseDivision,
          target: state.draft?.typing?.target ?? null,
          hint: !poolId
            ? null
            : differingTargets.length > 0
              ? `Differs: ${andList(differingTargets.map((t) => targetName(baseDivision, t)))}`
              : null,
          extra:
            poolId && differingTargets.length > 0
              ? reuseButton(doc, h, reuseNode, `says-reset-pool:${poolId}`, {
                  focusId: null,
                  iconName: "undo-2",
                  text: "Same shares as every provider",
                  disabled: mutationsDisabled(),
                  onclick: resetPool,
                })
              : null,
        })
      : null;

  const section = reuseNode("section:shares", () => h("section", { class: "d-wrap", "aria-labelledby": "divide-t" }));
  patchChildren(section, [header, barNode, saysNode]);
  return section;
}

export function renderAddBudget(ctx) {
  const { doc, h, root, reuseNode, state, getPress, scheduleAddPreview, buildAddSubmitPayload, canSubmitAddForm, submitAddForm, closeAddForm, canSendChange, revisionForPress, render } = ctx;
  const form = state.addForm;
  const overview = state.overview;
  if (!form || !overview) return null;
  const rowsOverview = form.rowsOverview ?? overview;
  const addPress = getPress("budget.add");
  const addBusy = addPress?.stage === "saving" || addPress?.stage === "checking";
  const baseDivision = rowsOverview.division;
  const displayDivision = form.effect?.division ?? baseDivision;
  const products = productsIn(overview);
  const isEpic = isEpicForm(form);
  const shareParsed = form.shareText.trim() === "" ? null : parsePercentInput(form.shareText);
  const shareInvalid = Boolean((form.tried && form.shareText.trim() === "") || (shareParsed && !shareParsed.ok) || form.refusal?.limit);
  // Another budget has the ID that the name makes, so the name is what to change.
  const nameTaken = form.refusal?.code === "budget-exists" ? form.refusal.message : null;
  const coversWrong = form.tried && !isEpic && form.covers.length === 0;

  // The first budget's form sets the reserve too, and what that gives back is free.
  const reserve = form.first ? parsePercentInput(form.reserveText) : null;
  const roomValue = Math.max(0, roomFor(form, baseDivision) + (reserve?.ok ? baseDivision.reserve.share - reserve.value : 0));
  const name = nameOf(form, overview);

  const fk = form.key;
  const saysNodes = [];
  if (form.conflictMessage) {
    saysNodes.push(
      reuseNode(`add-conflict-p:${fk}`, () => h("p", { class: "b-error", role: "alert" }), (el) => {
        if (el.textContent !== form.conflictMessage) el.textContent = form.conflictMessage;
      }),
    );
  }
  if (form.plan?.estimate?.pools?.length) {
    const estList = andList(form.plan.estimate.pools.map((ep) => `${pct(ep.needs)} of ${poolNameById(baseDivision, ep.pool)}`));
    const shortPools = shareParsed?.ok && !form.refusal ? form.plan.estimate.pools.filter((ep) => ep.needs > shareParsed.value) : [];
    const planSig = JSON.stringify([estList, shareParsed?.ok && !form.refusal ? shortPools.map((ep) => [ep.pool, ep.needs - shareParsed.value]) : null]);
    saysNodes.push(
      patchWhenChanged(reuseNode(`add-plan-p:${fk}`, () => h("p")), planSig, () => [
        doc.createTextNode(`Needs ${estList} this week. `),
        shareParsed?.ok && !form.refusal
          ? shortPools.length > 0
            ? h("span", { class: "b-warning" }, `${andList(shortPools.map((ep) => `${pct(ep.needs - shareParsed.value)} short on ${poolNameById(baseDivision, ep.pool)}`))}.`)
            : h("span", { class: "b-success" }, "Covered.")
          : null,
      ]),
    );
  }

  if (form.shareText.trim() === "") {
    if (form.tried) {
      saysNodes.push(
        reuseNode(`add-share-msg:${fk}`, () => h("p"), (el) => {
          el.className = "b-error";
          if (el.textContent !== "Enter a share.") el.textContent = "Enter a share.";
        }),
      );
    }
  } else if (shareParsed && !shareParsed.ok) {
    saysNodes.push(
      reuseNode(`add-share-msg:${fk}`, () => h("p"), (el) => {
        el.className = "b-error";
        if (el.textContent !== shareParsed.message) el.textContent = shareParsed.message;
      }),
    );
  } else if (form.refusal && !nameTaken) {
    const limit = form.refusal.limit;
    const p = reuseNode(`add-refusal-p:${fk}`, () => h("p", { class: "b-error" }, doc.createTextNode("")));
    const msgNode = p.firstChild;
    const leadText = limit ? `${form.refusal.message} ` : form.refusal.message;
    if (msgNode.nodeValue !== leadText) msgNode.nodeValue = leadText;
    const limitBtn = limit
      ? reuseButton(doc, h, reuseNode, `add-use-limit:${fk}`, {
          className: "b-link b-strong",
          focusId: null,
          text: `Use ${pct(limit.share)}`,
          onclick: () => {
            form.shareText = String(limit.share);
            scheduleAddPreview(true);
          },
        })
      : null;
    patchChildren(p, [msgNode, limitBtn]);
    saysNodes.push(p);
  } else if (form.effect) {
    const lowered = loweredLines(form, displayDivision);
    if (lowered.length > 0) {
      saysNodes.push(patchWhenChanged(reuseNode(`add-lowered-p:${fk}`, () => h("p")), lowered.join("\0"), () => [doc.createTextNode(`${lowered.join(". ")}.`)]));
    }
    // What the form lowered for a limit is said there already.
    const saidOf = new Set(lowered.length > 0 ? form.lowered.map(({ pool }) => pool) : []);
    const effect = { ...form.effect, notes: form.effect.notes.filter((note) => !saidOf.has(note.pool)) };
    const ch = form.effect.changes?.find(({ target, pool }) => target.kind === "budget" && pool === null);
    const leftText = ch?.left ? `${pct(ch.left.share)} left in ${ch.left.budget.name}.` : null;
    const effSig = JSON.stringify([form.effect, leftText]);
    saysNodes.push(
      patchWhenChanged(reuseNode(`add-effect-p:${fk}`, () => h("p")), effSig, () => [
        renderEffectLines({ h, division: displayDivision, effect, primaryTargetKey: form.effect.budget ? `budget:${form.effect.budget}` : null }),
        leftText ? doc.createTextNode(leftText) : null,
      ]),
    );

    for (const offer of form.effect.offers ?? []) {
      const poolName = poolNameById(displayDivision, offer.pool);
      const p = reuseNode(`add-offer-p:${fk}:${offer.pool}`, () => h("p", { class: "b-info" }, doc.createTextNode("")));
      const lead = `To keep open on ${poolName}: `;
      if (p.firstChild.nodeValue !== lead) p.firstChild.nodeValue = lead;
      const offerBtn = reuseButton(doc, h, reuseNode, `add-offer-btn:${fk}:${offer.pool}`, {
        className: "b-link b-strong",
        focusId: null,
        text: `${pct(offer.share)} on ${poolName}`,
        onclick: () => {
          form.exceptions = [...form.exceptions.filter((ex) => ex.pool !== offer.pool), { pool: offer.pool, share: offer.share }];
          scheduleAddPreview(true);
        },
      });
      patchChildren(p, [p.firstChild, offerBtn]);
      saysNodes.push(p);
    }
    for (const ex of form.exceptions) {
      const poolName = poolNameById(displayDivision, ex.pool);
      const p = reuseNode(`add-ex-p:${fk}:${ex.pool}`, () => h("p", { class: "b-info" }, doc.createTextNode("")));
      const lead = `${pct(ex.share)} on ${poolName}. `;
      if (p.firstChild.nodeValue !== lead) p.firstChild.nodeValue = lead;
      const exBtn = reuseButton(doc, h, reuseNode, `add-ex-btn:${fk}:${ex.pool}`, {
        className: "b-link b-strong",
        focusId: null,
        text: "Same shares as every provider",
        onclick: () => {
          form.exceptions = form.exceptions.filter((item) => item.pool !== ex.pool);
          scheduleAddPreview(true);
        },
      });
      patchChildren(p, [p.firstChild, exBtn]);
      saysNodes.push(p);
    }
  } else if (form.previewing) {
    saysNodes.push(reuseNode(`add-previewing-p:${fk}`, () => h("p", { class: "b-dim b-line" }, createIcon(doc, "loader-circle", "spin"), "Checking…")));
  }

  if (addPress?.stage === "checking") {
    saysNodes.push(reuseNode(`add-checking-p:${fk}`, () => h("p", { class: "b-dim b-line" }, createIcon(doc, "loader-circle", "spin"), "Checking whether the budget was added…")));
  } else if (form.previewError) {
    const p = reuseNode(`add-preview-err-p:${fk}`, () => h("p", { class: "b-error", role: "alert" }, doc.createTextNode("")));
    const lead = `${form.previewError} `;
    if (p.firstChild.nodeValue !== lead) p.firstChild.nodeValue = lead;
    const retryBtn = reuseButton(doc, h, reuseNode, "retry-add-preview-btn", {
      className: "b-link b-strong",
      text: "Retry preview",
      onclick: () => scheduleAddPreview(true),
    });
    patchChildren(p, [p.firstChild, retryBtn]);
    saysNodes.push(p);
  } else if (form.error) {
    saysNodes.push(
      reuseNode(`add-err-p:${fk}`, () => h("p", { class: "b-error", role: "alert" }), (el) => {
        if (el.textContent !== form.error) el.textContent = form.error;
      }),
    );
  }

  const nameInput = reuseNode(
    "af-name",
    () => {
      const el = h("input", { id: "af-name", "data-focus": "af-name", class: "b-input", maxlength: "100" });
      el.addEventListener("input", (e) => el._onInput?.(e));
      return el;
    },
    (el) => {
      syncInputValue(root, el, form.name);
      el.placeholder = suggestedName(form, overview);
      if (nameTaken || (form.tried && !name && !coversWrong)) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
      el._onInput = (e) => {
        form.name = e.currentTarget.value;
        scheduleAddPreview(false);
      };
    },
  );
  const nameField = reuseNode(`add-f-name:${fk}`, () => h("div", { class: "b-f" }, h("label", { for: "af-name" }, "Name")));
  patchChildren(nameField, [
    nameField.firstChild,
    nameInput,
    form.tried && !name && !coversWrong
      ? reuseNode(`add-name-err:${fk}`, () => h("span", { class: "b-error b-line", role: "alert" }, createIcon(doc, "circle-alert"), "Name missing"))
      : null,
    nameTaken
      ? patchWhenChanged(reuseNode(`add-name-taken:${fk}`, () => h("span", { class: "b-error b-line", role: "alert" })), nameTaken, () => [createIcon(doc, "circle-alert"), h("span", null, nameTaken)])
      : null,
  ]);

  let partOfField = null;
  if (!form.first && !form.owner && form.by === PLACES) {
    const prodSelect = reuseNode(
      "af-in",
      () => {
        const el = h("select", { id: "af-in", "data-focus": "af-in", class: "b-input" });
        el.addEventListener("change", (e) => el._onChange?.(e));
        return el;
      },
      (el) => {
        syncSelectOptions(
          h,
          el,
          [["", "None"], ...products.map((prod) => [prod.id, prod.name])],
          form.product ?? "",
        );
        el._onChange = (e) => {
          form.product = e.currentTarget.value || null;
          scheduleAddPreview(true);
        };
      },
    );
    partOfField = reuseNode(`add-f-in:${fk}`, () => h("div", { class: "b-f" }, h("label", { for: "af-in" }, "Part of")));
    patchChildren(partOfField, [partOfField.firstChild, prodSelect]);
  }

  const onShare = (keepShown) => (text) => {
    form.shareText = text;
    scheduleAddPreview(false, { keepShown });
  };
  const shareLine = renderShareField(ctx, { id: "af-share", focusId: "af-share", fk: `add:${fk}`, text: form.shareText, least: 0, most: roomValue, invalid: shareInvalid, saysId: "af-says", onText: onShare(false), onSlide: onShare(true) });
  const afSays = reuseNode(`add-says:${fk}`, () => h("div", { id: "af-says", role: "status", "aria-live": "polite", class: "b-says" }));
  patchChildren(afSays, saysNodes);
  const shareField = reuseNode(`add-f-share:${fk}`, () => h("div", { class: "b-f" }, h("label", { for: "af-share" }, "Share")));
  patchChildren(shareField, [shareField.firstChild, shareLine, renderStrip({ h, reuseNode, stripKey: `add-strip:${fk}`, division: displayDivision, freshBudgetId: form.effect?.budget ?? null }), afSays]);
  const switches = renderFormSwitches(ctx, form, { fk: `add:${fk}`, onChange: () => scheduleAddPreview(true) });

  let reserveField = null;
  if (form.first) {
    const resInput = reuseNode(
      "af-res",
      () => {
        const el = h("input", { id: "af-res", "data-focus": "af-res", type: "text", inputmode: "decimal", autocomplete: "off" });
        el.addEventListener("input", (e) => el._onInput?.(e));
        return el;
      },
      (el) => {
        syncInputValue(root, el, form.reserveText);
        el._onInput = (e) => {
          form.reserveText = e.currentTarget.value;
          scheduleAddPreview(false);
        };
      },
    );
    const resBox = reuseNode(`add-res-box:${fk}`, () => h("span", { class: "b-field" }, resInput, h("span", null, "%")));
    patchChildren(resBox, [resInput, resBox.lastChild]);
    const resLine = reuseNode(`add-res-line:${fk}`, () => h("div", { class: "b-share-line" }, resBox, h("span", { class: "b-dim" }, "of every provider’s week")));
    patchChildren(resLine, [resBox, resLine.lastChild]);
    reserveField = reuseNode(`add-f-res:${fk}`, () => h("div", { class: "b-f" }, h("label", { for: "af-res" }, "Reserve")));
    patchChildren(reserveField, [reserveField.firstChild, resLine]);
  }

  const fieldsCol = reuseNode(`add-fields:${fk}`, () => h("div", { class: "b-fields" }));
  patchChildren(fieldsCol, [nameField, partOfField, shareField, reserveField, switches]);

  const coversNode = renderCovers({
    doc,
    h,
    root,
    reuseNode,
    overview: form.rowsOverview ?? overview,
    value: form.covers,
    effectCovers: form.effect?.covers ?? null,
    effectDivision: form.effect?.division ?? null,
    selfId: form.effect?.budget ?? form.owner ?? null,
    onChange: (next) => {
      form.covers = next;
      scheduleAddPreview(true);
    },
    epic: isEpic,
    wrong: coversWrong,
    query: form.query,
    onQueryChange: (q) => {
      form.query = q;
      render();
    },
    idPrefix: "add-cov",
    by: form.by,
    onBy: (by) => {
      turnCovers(form, by);
      scheduleAddPreview(true);
    },
    epicOwner: form.owner,
    onEpic: (owner) => {
      const epic = (overview.planned ?? []).find((one) => one.owner === owner) ?? null;
      Object.assign(form, { owner, product: null, plan: epic?.estimate ? epic : null });
      const offer = epic?.estimate?.["offers-share"];
      if (offer) form.shareText = String(offer);
      scheduleAddPreview(true);
    },
  });

  const grid = reuseNode(`add-grid:${fk}`, () => h("div", { class: "b-place-grid" }));
  patchChildren(grid, [fieldsCol, coversNode, renderLastWeek(ctx, form, { fk: `add:${fk}` })]);

  const addCanSend = canSubmitAddForm(form);
  const addPayload = buildAddSubmitPayload(form);
  const addKeyPayload =
    addCanSend && addPayload
      ? addPayload
      : {
          disabled: true,
          revision: revisionForPress(form),
          name,
          share: form.shareText,
          covers: form.covers,
          product: form.product,
          reserve: form.first ? form.reserveText : null,
        };
  const addKey = controlIdentityKey("add-budget-submit", addKeyPayload);

  const submitBtn = reuseButton(doc, h, reuseNode, addKey, {
    type: "submit",
    className: "b-btn b-primary",
    attrs: { "data-action": "add-budget-submit" },
    // What is missing is said after a press.
    disabled: !addCanSend && !(canSendChange() && !addBusy && !addPress && (!name || (!isEpic && form.covers.length === 0) || !shareParsed)),
    payload: addCanSend ? addPayload : null,
    iconName: addBusy ? "loader-circle" : null,
    iconCls: addBusy ? "spin" : "",
    text: addPress?.stage === "checking" ? "Checking…" : addPress?.stage === "saving" ? "Adding…" : "Add budget",
  });

  const cancelBtn = reuseButton(doc, h, reuseNode, `add-cancel:${fk}`, {
    className: "b-btn",
    attrs: { "data-action": "cancel-form" },
    focusId: null,
    disabled: addBusy,
    text: "Cancel",
    onclick: closeAddForm,
  });

  const footer = reuseNode(`add-footer:${fk}`, () => h("footer", { class: "b-acts" }));
  patchChildren(footer, [submitBtn, cancelBtn]);

  const formEl = reuseNode(
    `add-form:${fk}`,
    () => {
      const el = h("form", { class: "b-place", "aria-label": "Add a budget", novalidate: true });
      el.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          el._onEscape?.();
        }
      });
      el.addEventListener("submit", (e) => {
        e.preventDefault();
        el._onSubmit?.(e);
      });
      return el;
    },
    (el) => {
      el._onEscape = closeAddForm;
      el._onSubmit = (e) => void submitAddForm(e.submitter?._payload ?? null);
    },
  );
  patchChildren(formEl, [grid, footer]);
  return formEl;
}

export function renderEditBudget(ctx) {
  const { doc, h, root, reuseNode, state, canSendChange, getPress, mutationsDisabled, closeEditForm, toggleEditCover, scheduleEditPreview, buildEditSubmitPayload, canSubmitEditForm, submitEditForm, startPress, revisionForPress, render } = ctx;
  const overview = state.overview;
  const editing = state.editForm;
  const rowsOverview = editing.rowsOverview ?? overview;
  const formBudget = rowsOverview.division.budgets.find((b) => b.id === editing.budgetId);
  if (!formBudget) return null;
  const budget = formBudget;
  const currentCovers = editing.covers;
  const editPress = getPress(`budget.edit:${formBudget.id}`);
  const removePress = getPress(`rm-budget-${formBudget.id}`);
  const editBusy = editPress?.stage === "saving" || editPress?.stage === "checking";
  const removeBusy = removePress?.stage === "saving" || removePress?.stage === "checking";
  const isEpic = Boolean(formBudget.product || formBudget.id.includes("/"));
  const coversMissing = !isEpic && currentCovers.length === 0;
  const coversWrong = editing.tried && coversMissing;
  const displayDivision = editing.effect?.division ?? rowsOverview.division;

  const bid = formBudget.id;
  const saysNodes = [];
  if (editing.conflictMessage) {
    saysNodes.push(
      reuseNode(`edit-conflict-p:${bid}`, () => h("p", { class: "b-error", role: "alert" }), (el) => {
        if (el.textContent !== editing.conflictMessage) el.textContent = editing.conflictMessage;
      }),
    );
  }
  const shareParsed = parsePercentInput(editing.shareText);
  if (!shareParsed.ok) {
    saysNodes.push(
      reuseNode(`edit-share-p:${bid}`, () => h("p", { class: "b-error" }), (el) => {
        if (el.textContent !== shareParsed.message) el.textContent = shareParsed.message;
      }),
    );
  } else if (editing.refusal) {
    const { message, limit } = editing.refusal;
    const p = reuseNode(`edit-refusal-p:${bid}`, () => h("p", { class: "b-error", role: "alert" }, doc.createTextNode("")));
    const lead = limit ? `${message} ` : message;
    if (p.firstChild.nodeValue !== lead) p.firstChild.nodeValue = lead;
    patchChildren(p, [p.firstChild, limit
      ? reuseButton(doc, h, reuseNode, `edit-use-limit:${bid}`, {
          className: "b-link b-strong",
          focusId: null,
          text: `Use ${pct(limit.share)}`,
          onclick: () => {
            editing.shareText = String(limit.share);
            scheduleEditPreview(true);
          },
        })
      : null]);
    saysNodes.push(p);
  } else if (editing.effect) {
    const lines = renderEffectLines({ h, division: displayDivision, effect: editing.effect, primaryTargetKey: `budget:${budget.id}` });
    const left = editing.effect.changes?.[0]?.left;
    if (left) lines.push(doc.createTextNode(`${pct(left.share)} left in ${left.budget.name}.`));
    if (lines.length > 0) {
      saysNodes.push(
        patchWhenChanged(reuseNode(`edit-effect-p:${bid}`, () => h("p")), JSON.stringify(editing.effect), () => lines),
      );
    }
  } else if (editing.previewing) {
    saysNodes.push(reuseNode(`edit-previewing-p:${bid}`, () => h("p", { class: "b-dim b-line" }, createIcon(doc, "loader-circle", "spin"), "Checking…")));
  }

  if (editPress?.stage === "checking") {
    saysNodes.push(reuseNode(`edit-checking-p:${bid}`, () => h("p", { class: "b-dim b-line" }, createIcon(doc, "loader-circle", "spin"), "Checking whether changes were saved…")));
  } else if (editing.previewError) {
    const p = reuseNode(`edit-preview-err-p:${bid}`, () => h("p", { class: "b-error", role: "alert" }, doc.createTextNode("")));
    const lead = `${editing.previewError} `;
    if (p.firstChild.nodeValue !== lead) p.firstChild.nodeValue = lead;
    const retryBtn = reuseButton(doc, h, reuseNode, `retry-edit-preview-btn-${budget.id}`, {
      className: "b-link b-strong",
      text: "Retry preview",
      onclick: () => scheduleEditPreview(true),
    });
    patchChildren(p, [p.firstChild, retryBtn]);
    saysNodes.push(p);
  } else if (editing.error) {
    saysNodes.push(
      reuseNode(`edit-err-p:${bid}`, () => h("p", { class: "b-error", role: "alert" }), (el) => {
        if (el.textContent !== editing.error) el.textContent = editing.error;
      }),
    );
  }

  const nameInput = reuseNode(
    `ef-name-${budget.id}`,
    () => {
      const el = h("input", { id: `ef-${budget.id}`, "data-focus": `ef-name-${budget.id}`, class: "b-input", maxlength: "100" });
      el.addEventListener("input", (e) => el._onInput?.(e));
      return el;
    },
    (el) => {
      syncInputValue(root, el, editing.name);
      if (editing.tried && !editing.name.trim()) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
      el._onInput = (e) => {
        editing.name = e.currentTarget.value;
        scheduleEditPreview(false);
      };
    },
  );
  const nameField = reuseNode(`edit-f-name:${bid}`, () => h("div", { class: "b-f" }, h("label", { for: `ef-${budget.id}` }, "Name")));
  patchChildren(nameField, [
    nameField.firstChild,
    nameInput,
    editing.tried && !editing.name.trim()
      ? reuseNode(`edit-name-err:${bid}`, () => h("span", { class: "b-error b-line", role: "alert" }, createIcon(doc, "circle-alert"), "Name missing"))
      : null,
  ]);

  const saysEl = reuseNode(`edit-says:${bid}`, () => h("div", { id: `ef-says-${bid}`, class: "b-says", role: "status", "aria-live": "polite" }));
  patchChildren(saysEl, saysNodes);
  const onShare = (keepShown) => (text) => {
    editing.shareText = text;
    scheduleEditPreview(false, { keepShown });
  };
  const shareField = reuseNode(`edit-f-share:${bid}`, () => h("div", { class: "b-f" }, h("label", { for: `ef-share-${bid}` }, "Share")));
  patchChildren(shareField, [shareField.firstChild, renderShareField(ctx, {
    id: `ef-share-${bid}`, focusId: `ef-share-${bid}`, fk: `edit:${bid}`, text: editing.shareText,
    least: formBudget.least, most: formBudget.most, invalid: !shareParsed.ok || Boolean(editing.refusal?.limit), saysId: `ef-says-${bid}`,
    onText: onShare(false), onSlide: onShare(true),
  }), saysEl]);
  const switches = renderFormSwitches(ctx, editing, { fk: `edit:${bid}`, onChange: () => scheduleEditPreview(true) });

  const fieldsCol = reuseNode(`edit-fields:${bid}`, () => h("div", { class: "b-fields" }));
  patchChildren(fieldsCol, [nameField, shareField, switches]);

  const coversNode = renderCovers({
    doc,
    h,
    root,
    reuseNode,
    overview: rowsOverview,
    value: currentCovers,
    effectCovers: editing.effect?.covers ?? null,
    effectDivision: editing.effect?.division ?? null,
    onChange: (_next, toggled) => {
      toggleEditCover(toggled);
    },
    selfId: budget.id,
    epic: isEpic,
    wrong: coversWrong,
    query: editing.query,
    onQueryChange: (q) => {
      editing.query = q;
      render();
    },
    idPrefix: `edit-${budget.id}`,
    by: editing.by,
    // An epic's budget covers no types of work, and nor does one with epics inside.
    onBy: isEpic || rowsOverview.division.budgets.some((b) => b.product === bid) ? null : (by) => {
      turnCovers(editing, by);
      scheduleEditPreview(true);
    },
  });

  const grid = reuseNode(`edit-grid:${bid}`, () => h("div", { class: "b-place-grid" }));
  patchChildren(grid, [fieldsCol, coversNode, renderLastWeek(ctx, editing, { fk: `edit:${bid}` })]);

  const editCanSend = canSubmitEditForm(editing);
  const editPayload = buildEditSubmitPayload(editing);
  const editKeyPayload =
    editCanSend && editPayload
      ? editPayload
      : { disabled: true, ...editPayload, revision: revisionForPress(editing) };
  const editKey = controlIdentityKey("edit-budget-submit", editKeyPayload);

  const saveBtn = reuseButton(doc, h, reuseNode, editKey, {
    type: "submit",
    className: "b-btn b-primary",
    attrs: { "data-action": "edit-budget-submit", "data-budget-id": bid },
    disabled: !editCanSend && !(canSendChange() && !editPress && (!editing.name.trim() || coversMissing)),
    payload: editCanSend ? editPayload : null,
    iconName: editBusy ? "loader-circle" : null,
    iconCls: editBusy ? "spin" : "",
    text: editPress?.stage === "checking" ? "Checking…" : editPress?.stage === "saving" ? "Saving…" : "Save",
  });

  const cancelBtn = reuseButton(doc, h, reuseNode, `edit-cancel:${bid}`, {
    className: "b-btn",
    attrs: { "data-action": "cancel-form" },
    focusId: null,
    disabled: editBusy || removeBusy,
    text: "Cancel",
    onclick: () => closeEditForm(budget.id),
  });

  const removePayload = { revision: revisionForPress(editing), budget: bid };
  const removeBtn = reuseButton(doc, h, reuseNode, controlIdentityKey("edit-budget-remove", removePayload), {
    className: "b-btn b-ghost b-end",
    attrs: { "data-action": "edit-budget-remove", "data-budget-id": bid },
    disabled: Boolean(editPress) || Boolean(removePress) || mutationsDisabled(),
    iconName: removeBusy ? "loader-circle" : "trash-2",
    iconCls: removeBusy ? "spin" : "",
    text: removeBusy ? "Removing…" : "Remove budget",
    onclick: () => {
      if (!canSendChange()) return;
      editing.conflictMessage = null;
      editing.error = null;
      void startPress({
        scopeKey: `rm-budget-${bid}`,
        action: "budget.remove",
        payload: removePayload,
        label: `Remove ${formBudget.name}`,
        summary: (res) => `${formBudget.name} removed. Its use counts in ${res["counts-in"]?.name ?? "Unassigned"}`,
        onOk: () => {
          state.rows.delete(budget.id);
          state.editForm = null;
        },
        onRefused: (refused) => {
          if (state.editForm === editing) {
            editing.effect = null;
            editing.previewedKey = null;
            if (refused.code === "division-changed") {
              editing.conflictMessage = refused.message;
              editing.rebasePending = true;
            } else {
              editing.error = refused.message;
            }
          }
        },
        onLocalError: (message) => {
          if (state.editForm === editing) editing.error = message;
        },
      });
    },
  });

  const footer = reuseNode(`edit-footer:${bid}`, () => h("footer", { class: "b-acts" }));
  patchChildren(footer, [saveBtn, cancelBtn, removeBtn]);

  const formEl = reuseNode(
    `edit-form:${bid}`,
    () => {
      const el = h("form", { class: "b-place", novalidate: true });
      el.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          el._onEscape?.();
        }
      });
      el.addEventListener("submit", (e) => {
        e.preventDefault();
        el._onSubmit?.(e);
      });
      return el;
    },
    (el) => {
      const aria = `Edit ${formBudget.name}`;
      if (el.getAttribute("aria-label") !== aria) el.setAttribute("aria-label", aria);
      el._onEscape = () => closeEditForm(bid);
      el._onSubmit = (e) => void submitEditForm(e.submitter?._payload ?? null);
    },
  );
  patchChildren(formEl, [grid, footer]);
  return formEl;
}
