// Another share of a budget for each allowance of one provider, such as Antigravity's two. They are weeks of their own,
// so a person can divide them differently. Nothing of it shows while the shares are the same. A limit that is only a
// part of another's week, such as Fable's, has no share of its own here.
import { callBroam } from "./api.mjs";
import { controlIdentityKey, createIcon, patchChildren, patchWhenChanged, reuseButton, syncInputValue, syncSelectOptions } from "./dom.mjs";
import { andList, DIVISION_CHANGED_MESSAGE, parsePercentInput, pct, renderEffectLines, startingShareOf, targetKey, targetName } from "./format.mjs";

const RESERVE = { kind: "reserve" };
const targetsIn = (division) => [...division.budgets.filter(({ id }) => id !== "unassigned").map(({ id }) => ({ kind: "budget", budget: id })), RESERVE];

/** What a target has of each allowance. */
const sharesOf = (column, division, target) => column.groups.map(([pool]) => startingShareOf(division, target, pool.id));
const isSplit = (shares) => shares.some(({ differs }) => differs) && new Set(shares.map(({ share }) => share)).size > 1;

export const canSeparate = (column, overview) => column.groups.length > 1 && overview["limits-set"] && overview.division.budgets.length > 1;

export function createSeparateShares({ host, signal, state, render }) {
  let controller = null;
  let timer = null;
  const stop = () => {
    controller?.abort();
    clearTimeout(timer);
  };

  /** The shares that the person changed, or why one of them is none. */
  function changesOf(form, column) {
    const changes = [];
    for (const group of column.groups) {
      const typed = parsePercentInput(form.texts[group[0].id]);
      if (!typed.ok) return { error: typed.message, pool: group[0].id };
      if (!form.isReset && typed.value === form.base[group[0].id]) continue;
      for (const { id } of group) changes.push({ target: form.target, pool: id, share: form.isReset ? null : typed.value });
    }
    return { changes };
  }

  /** Begins anew with what the target has now. */
  function fill(form, column) {
    const shares = sharesOf(column, state.overview.division, form.target);
    form.base = Object.fromEntries(column.groups.map(([pool], at) => [pool.id, shares[at].share]));
    form.texts = Object.fromEntries(Object.entries(form.base).map(([pool, share]) => [pool, String(share)]));
    Object.assign(form, { isReset: false, effect: null, refusal: null, error: null, notice: null, revision: state.overview.division.revision });
  }

  function open(column, target) {
    stop();
    const form = { provider: column.id, target: target ?? targetsIn(state.overview.division)[0] };
    Object.assign(state, { splitForm: form, resetForm: null, promoForm: null });
    fill(form, column);
  }

  function preview(form, column, wait = 150) {
    stop();
    form.refusal = form.error = null;
    form.isPreviewing = false;
    const { changes, error } = changesOf(form, column);
    if (error || changes.length === 0) {
      form.effect = null;
      return render();
    }
    form.isPreviewing = true;
    controller = new AbortController();
    const { signal: own } = controller;
    timer = setTimeout(async () => {
      const answer = await callBroam(host, "shares.preview", { changes }, { signal: signal ? AbortSignal.any([signal, own]) : own, viewSignal: signal });
      if (own.aborted || signal?.aborted || state.splitForm !== form || answer.kind === "session_changed") return;
      Object.assign(form, { isPreviewing: false, effect: answer.ok ? answer.result : null, refusal: answer.refused ?? null, error: answer.ok || answer.refused ? null : answer.message });
      render();
    }, wait);
    render();
  }

  /** Takes over what somebody else divided meanwhile. */
  function follow(form, column) {
    const { division } = state.overview;
    if (form.revision === division.revision) return;
    if (!targetsIn(division).some((one) => targetKey(one) === targetKey(form.target))) {
      fill(Object.assign(form, { target: targetsIn(division)[0] }), column);
      form.notice = DIVISION_CHANGED_MESSAGE;
      return;
    }
    const shares = sharesOf(column, division, form.target);
    const isSame = column.groups.every(([pool], at) => form.base[pool.id] === shares[at].share);
    form.revision = division.revision;
    if (!isSame) {
      fill(form, column);
      form.notice = DIVISION_CHANGED_MESSAGE;
    } else if (form.effect) queueMicrotask(() => state.splitForm === form && preview(form, column, 0));
  }
  return { open, fill, preview, follow, changesOf, stop };
}

/** In an open column, each budget whose shares differ there. A press changes or ends that. */
export function renderSplitLines(ctx, column) {
  const { h, doc, reuseNode, state, mutationsDisabled, separateShares, setPendingFocus, render } = ctx;
  if (!canSeparate(column, state.overview) || state.splitForm?.provider === column.id) return [];
  const { division } = state.overview;
  return targetsIn(division).flatMap((target) => {
    const shares = sharesOf(column, division, target);
    if (!isSplit(shares)) return [];
    const text = `${targetName(division, target)}: ${andList(shares.map(({ share }, at) => `${pct(share)} of ${column.groups[at][0].name}`))}`;
    return [reuseButton(doc, h, reuseNode, `split-line-${column.id}-${targetKey(target)}`, {
      className: "b-note b-expected",
      disabled: mutationsDisabled(),
      update: (el) => patchWhenChanged(el, text, () => [h("span", null, text)]),
      onclick: () => {
        separateShares.open(column, target);
        state.columns.set(column.id, true);
        setPendingFocus(`split-${column.groups[0][0].id}`);
        render();
      },
    })];
  });
}

export function renderSplitForm(ctx, column) {
  const { h, doc, root, reuseNode, state, getPress, canSendChange, startPress, setPendingFocus, render, separateShares } = ctx;
  const form = state.splitForm;
  separateShares.follow(form, column);
  const { division } = state.overview;
  const key = (name) => `split-${name}-${column.id}`;
  const press = getPress("shares");
  const isBusy = press?.stage === "saving" || press?.stage === "checking";
  const wrong = separateShares.changesOf(form, column);
  const name = targetName(division, form.target);
  const close = () => {
    separateShares.stop();
    state.splitForm = null;
    setPendingFocus(key("add"));
    render();
  };
  const send = () => {
    const { changes } = separateShares.changesOf(form, column);
    if (!canSendChange() || press || !changes?.length || !form.effect || form.effect.division.revision !== division.revision) return;
    const label = form.isReset ? `${name} same as everywhere on ${column.name}` : `${name} ${andList(column.groups.filter(([pool]) => changes.some((one) => one.pool === pool.id)).map(([pool]) => `${pct(changes.find((one) => one.pool === pool.id).share)} of ${pool.name}`))}`;
    const fails = (found) => {
      if (state.splitForm === form) Object.assign(form, { effect: null, ...found });
    };
    void startPress({
      scopeKey: "shares",
      action: "shares.save",
      payload: { revision: division.revision, changes },
      label,
      summary: label,
      okFocus: () => [key("add")],
      onRefused: (refused) => fails(refused.code === "division-changed" ? { notice: refused.message } : { refusal: refused }),
      onLocalError: (message) => fails({ error: message }),
    });
  };

  const targetSelect = reuseNode(key("target"), () => {
    const sel = h("select", { class: "b-input", id: key("target"), "data-focus": key("target") });
    sel.addEventListener("change", (event) => sel._onChange?.(event));
    return sel;
  });
  const targets = targetsIn(division);
  syncSelectOptions(h, targetSelect, targets.map((target) => [targetKey(target), targetName(division, target)]), targetKey(form.target));
  targetSelect._onChange = (event) => {
    separateShares.stop();
    form.target = targets.find((target) => targetKey(target) === event.currentTarget.value);
    separateShares.fill(form, column);
    render();
  };
  const targetField = reuseNode(key("target") + ":field", () => h("label", { for: key("target") }, h("span", null, "Budget")));
  patchChildren(targetField, [targetField.firstChild, targetSelect]);

  const shareFields = column.groups.map(([pool]) => {
    const id = `split-${pool.id}`;
    const input = reuseNode(id, () => {
      const el = h("input", { id, "data-focus": id, type: "text", inputmode: "decimal", autocomplete: "off", "aria-describedby": key("says") });
      el.addEventListener("input", (event) => el._onInput?.(event.currentTarget.value));
      return el;
    });
    syncInputValue(root, input, form.texts[pool.id]);
    if (wrong.pool === pool.id || form.refusal?.limit?.pool === pool.id) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    input._onInput = (text) => {
      form.texts[pool.id] = text;
      form.isReset = false;
      form.notice = null;
      separateShares.preview(form, column);
    };
    const field = reuseNode(id + ":field", () => h("label", { for: id }, h("span"), h("span", { class: "b-field" }, input, h("span", { "aria-hidden": "true" }, "%"))));
    if (field.firstChild.textContent !== pool.name) field.firstChild.textContent = pool.name;
    return field;
  });
  const fields = reuseNode(key("fields"), () => h("div", { class: "x-fields" }));
  patchChildren(fields, [targetField, ...shareFields]);

  const limit = form.refusal?.limit;
  const lines = [];
  if (form.notice) lines.push(h("p", { class: "b-warning" }, form.notice));
  if (wrong.error) lines.push(h("p", { class: "b-error" }, wrong.error));
  else if (form.refusal ?? form.error) lines.push(h("p", { class: "b-error" }, form.refusal?.message ?? form.error));
  else if (form.effect) {
    const change = form.effect.changes.at(-1);
    const effects = renderEffectLines({ h, division: form.effect.division, effect: form.effect, primaryTargetKey: targetKey(form.target) });
    const left = form.effect.changes.filter(({ left: of }) => of).map(({ pool, left: of }) => `${pct(of.share)} of ${column.pools.find(({ id }) => id === pool)?.name}`);
    if (change.left) effects.push(h("span", null, `${change.left.budget.name} has ${andList(left)} left.`));
    lines.push(h("p", null, effects));
  } else if (form.isPreviewing) lines.push(h("p", { class: "b-dim b-line" }, createIcon(doc, "loader-circle", "spin"), "Checking…"));
  const says = patchWhenChanged(reuseNode(key("says"), () => h("div", { id: key("says"), class: "b-says", role: "status" })), JSON.stringify([form.notice, wrong.error, form.refusal, form.error, form.effect, form.isPreviewing]), () => lines);

  const shares = sharesOf(column, division, form.target);
  const canSave = canSendChange() && !press && !wrong.error && wrong.changes.length > 0 && form.effect?.division.revision === division.revision;
  const acts = reuseNode(key("acts"), () => h("div", { class: "b-acts" }));
  patchChildren(acts, [
    reuseButton(doc, h, reuseNode, key("save"), { type: "submit", className: "b-btn b-primary", disabled: !canSave, iconName: isBusy ? "loader-circle" : null, iconCls: isBusy ? "spin" : "", text: isBusy ? "Saving…" : "Save" }),
    limit ? reuseButton(doc, h, reuseNode, key("limit"), {
      text: `Use ${pct(limit.share)}`,
      onclick: () => {
        form.texts[limit.pool] = String(limit.share);
        separateShares.preview(form, column, 0);
      },
    }) : null,
    reuseButton(doc, h, reuseNode, key("cancel"), { disabled: isBusy, text: "Cancel", onclick: close }),
    shares.some(({ differs }) => differs) && !form.isReset
      ? reuseButton(doc, h, reuseNode, controlIdentityKey("split-same", { target: form.target }), {
          className: "b-btn b-ghost",
          iconName: "undo-2",
          disabled: !canSendChange() || Boolean(press),
          text: "Same shares as every provider",
          onclick: () => {
            const common = startingShareOf(division, form.target, null).share;
            form.isReset = true;
            form.texts = Object.fromEntries(column.groups.map(([pool]) => [pool.id, String(common)]));
            separateShares.preview(form, column, 0);
          },
        })
      : null,
  ]);
  const el = reuseNode(key("form"), () => {
    const made = h("form", { class: "x-form", "aria-label": `Separate shares of ${column.name}`, novalidate: true });
    made.addEventListener("submit", (event) => {
      event.preventDefault();
      made._onSubmit?.();
    });
    made.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      made._onEscape?.();
    });
    return made;
  });
  el._onSubmit = send;
  el._onEscape = close;
  patchChildren(el, [fields, says, acts]);
  return el;
}

export const separateSharesKey = (column) => `split-add-${column.id}`;
