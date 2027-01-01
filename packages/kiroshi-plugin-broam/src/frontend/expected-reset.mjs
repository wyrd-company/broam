// A reset that a person expects because the provider announced it: its line in the provider's column, and the
// form there that enters, changes and removes it. Broam says what follows from it.
import { controlIdentityKey, createIcon, patchChildren, patchWhenChanged, reuseButton, syncInputValue, syncSelectOptions } from "./dom.mjs";
import { dateValueOf, formatClockTime, formatShortTime, fullName } from "./format.mjs";
import { expectsReset } from "./providers.mjs";

const DAY = 86_400_000;
const nowOf = (ctx) => Date.parse(ctx.state.overview.at);

/** "today 18:00", or "Sat 18:00" on another day. */
function soon(iso, now) {
  return dateValueOf(new Date(iso)) === dateValueOf(new Date(now)) ? "today " + formatClockTime(iso) : formatShortTime(iso, { nowMs: now });
}
export const resetExpected = (pool, now) => "Reset expected " + soon(pool["plan-until"], now);

const isPlain = (pool) => fullName(pool) === pool.name;
const resetOf = (pool) => (isPlain(pool) ? `${pool.name} reset` : `Reset for ${fullName(pool)}`);
export const expectedResetRemoved = (pool) => (isPlain(pool) ? `Expected ${pool.name} reset removed` : `Expected reset for ${fullName(pool)} removed`);

/** The entry that was made for this very limit. A limit that is a part of a week can go by that week's. */
const ownEntry = (pool) => (pool["expected-reset"]?.pool === pool.id ? pool["expected-reset"] : null);

/** The days from today to the last on which a reset can come, as the values of a date field with their names. */
function daysUntil(end, now) {
  const days = [];
  const last = dateValueOf(new Date(end));
  for (let at = new Date(now); ; at = new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, 12)) {
    const value = dateValueOf(at);
    days.push([value, days.length === 0 ? "Today" : new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "long" }).format(at)]);
    if (value >= last || days.length > 8) return days;
  }
}

/** What the reset can refill: each limit of the provider without an entry, and `pool`, whose entry is being changed. */
function refillsOf(column, pool = null) {
  const began = column.pools.filter((one) => one["began-at"] && one["resets-at"]);
  // A reset of the whole week refills what is a part of it, so that is not asked for beside one.
  const hasEntry = (id) => id !== pool && column.pools.some((one) => one.id === id && ownEntry(one));
  const free = began.filter((one) => one.id === pool || (!ownEntry(one) && !hasEntry(one.inside?.pool)));
  const nameIn = (one) => (one.inside ? one.name.replace(column.name + " ", "") : column.groups.length > 1 ? one.name : "The whole week");
  const choices = free.map((one) => ({ id: one.id, name: nameIn(one), pools: [one] }));
  const outer = free.filter((one) => !one.inside);
  return pool === null && outer.length > 1 ? [...choices, { id: "all", name: outer.length === 2 ? "Both" : "All", pools: outer }] : choices;
}

export const canExpectReset = (column) => refillsOf(column).length > 0;

/** Opens the form, for a new entry or for the one of a limit. */
export function openResetForm(ctx, column, pool = null) {
  const { state, setPendingFocus, render } = ctx;
  const now = nowOf(ctx);
  const [first] = refillsOf(column, pool);
  if (!first) return;
  const entry = pool && ownEntry(column.pools.find(({ id }) => id === pool));
  // What a person works in does not close by itself, as when nothing in it is about to run out any more.
  state.columns.set(column.id, true);
  const isAhead = entry && Date.parse(entry.at) > now;
  Object.assign(state, {
    promoForm: null,
    splitForm: null,
    resetForm: {
      provider: column.id,
      pool,
      target: pool ?? first.id,
      day: dateValueOf(new Date(isAhead ? entry.at : now)),
      time: isAhead ? formatClockTime(entry.at) : "",
      error: null,
    },
  });
  setPendingFocus(`reset-time-${column.id}`);
  render();
}

/** What the column of a provider says of an expected reset. In an open column a press changes it. */
export function renderResetLine(ctx, column, pool) {
  const { h, doc, reuseNode, state, mutationsDisabled } = ctx;
  const { open } = column;
  const entry = pool["expected-reset"];
  if (!entry || (!open && !expectsReset(pool))) return null;
  // The line of the whole week stands right above that of a part of it.
  if (entry.pool !== pool.id && open) return null;
  if (state.resetForm?.provider === column.id && state.resetForm.pool === pool.id) return null;
  const missed = entry.state === "missed";
  const text = missed ? "Expected reset did not come"
    : entry.state === "unknown" ? "Expected reset not confirmed"
    : resetExpected(pool, nowOf(ctx));
  const className = "b-note b-expected" + (missed ? " b-warning" : "");
  const children = () => [createIcon(doc, "calendar-clock"), h("span", null, text)];
  if (!open) return h("span", { class: className }, children());
  return reuseButton(doc, h, reuseNode, `reset-line-${pool.id}`, {
    className,
    disabled: mutationsDisabled(),
    title: entry.by,
    update: (el) => patchWhenChanged(el, text, children),
    onclick: () => openResetForm(ctx, column, pool.id),
  });
}

/** The time that the form says, or why it cannot be. */
function timeOf(form, end, now) {
  const typed = /^([01]?\d|2[0-3])(?:[:.]?([0-5]\d))?$/u.exec(form.time.trim());
  if (!typed) return { error: "A time, such as 18:00" };
  const at = new Date(`${form.day}T${typed[1].padStart(2, "0")}:${typed[2] ?? "00"}:00`).getTime();
  if (!(at > now)) return { error: `Later than today ${formatClockTime(new Date(now).toISOString())}` };
  if (at >= end) return { error: `Before ${formatShortTime(new Date(end).toISOString(), { nowMs: now })}, when the week resets` };
  return { at: new Date(at).toISOString().replace(".000Z", "Z") };
}

export function renderResetForm(ctx, column) {
  const { h, doc, root, reuseNode, state, getPress, canSendChange, startPress, setPendingFocus, render } = ctx;
  const form = state.resetForm;
  const now = nowOf(ctx);
  // The entry or the last limit without one can go while the form is open, when a reset came.
  if (form.pool && !column.pools.some((one) => one.id === form.pool && ownEntry(one))) form.pool = null;
  const refills = refillsOf(column, form.pool);
  const goal = refills.find(({ id }) => id === form.target) ?? refills[0];
  if (!goal) {
    state.resetForm = null;
    return null;
  }
  form.target = goal.id;
  const end = Math.min(...goal.pools.map((pool) => Date.parse(pool["resets-at"])));
  const days = daysUntil(end, now);
  if (!days.some(([value]) => value === form.day)) form.day = days[0][0];
  const scopeKey = `reset:${column.id}`;
  const press = getPress(scopeKey);
  const isBusy = press?.stage === "saving" || press?.stage === "checking";
  const key = (name) => `reset-${name}-${column.id}`;
  const close = () => {
    state.resetForm = null;
    setPendingFocus(form.pool ? `reset-line-${form.pool}` : key("add"), key("add"));
    render();
  };
  const change = (name) => (event) => {
    form[name] = event.currentTarget.value;
    form.error = null;
    render();
  };
  const send = (resets, label, focus) => startPress({
    scopeKey,
    action: "reset.expect",
    payload: { resets },
    label,
    summary: label,
    okFocus: () => focus,
    onRefused: ({ message }) => {
      if (state.resetForm === form) form.error = message;
    },
    onLocalError: (message) => {
      if (state.resetForm === form) form.error = message;
    },
  });
  const submit = () => {
    if (!canSendChange() || press) return;
    const { at, error } = timeOf(form, end, now);
    if (error) {
      form.error = error;
      setPendingFocus(key("time"));
      return render();
    }
    const moved = form.pool && !goal.pools.some(({ id }) => id === form.pool) ? [{ pool: form.pool, at: null }] : [];
    void send([...moved, ...goal.pools.map(({ id }) => ({ pool: id, at }))], `${goal.pools.length > 1 ? `${column.name} reset` : resetOf(goal.pools[0])} expected ${soon(at, now)}`, [`reset-line-${goal.pools[0].id}`]);
  };

  const select = (name, label, options, value) => {
    const el = reuseNode(key(name), () => {
      const sel = h("select", { class: "b-input", id: key(name), "data-focus": key(name) });
      sel.addEventListener("change", (event) => sel._onChange?.(event));
      return sel;
    });
    syncSelectOptions(h, el, options, value);
    el._onChange = change(name);
    const field = reuseNode(key(name) + ":field", () => h("label", { for: key(name) }, h("span", null, label)));
    patchChildren(field, [field.firstChild, el]);
    return field;
  };
  const time = reuseNode(key("time"), () => {
    const el = h("input", { class: "b-input x-time", id: key("time"), "data-focus": key("time"), inputmode: "numeric", autocomplete: "off", placeholder: "18:00", "aria-describedby": key("error") });
    el.addEventListener("input", (event) => el._onInput?.(event));
    return el;
  }, (el) => {
    syncInputValue(root, el, form.time);
    if (form.error) el.setAttribute("aria-invalid", "true");
    else el.removeAttribute("aria-invalid");
    el._onInput = change("time");
  });
  const timeField = reuseNode(key("time") + ":field", () => h("label", { for: key("time") }, h("span", null, "Time")));
  patchChildren(timeField, [timeField.firstChild, time]);
  const fields = reuseNode(key("fields"), () => h("div", { class: "x-fields" }));
  patchChildren(fields, [
    select("day", "Reset expected", days, form.day),
    timeField,
    column.pools.length > 1 ? select("target", "Refills", refills.map(({ id, name }) => [id, name]), form.target) : null,
  ]);
  const error = reuseNode(key("error"), () => h("p", { class: "b-error b-line", id: key("error"), role: "alert" }));
  patchWhenChanged(error, form.error ?? "", () => (form.error ? [createIcon(doc, "circle-alert"), h("span", null, form.error)] : []));

  const acts = reuseNode(key("acts"), () => h("div", { class: "b-acts" }));
  patchChildren(acts, [
    reuseButton(doc, h, reuseNode, key("save"), {
      type: "submit",
      className: "b-btn b-primary",
      disabled: !canSendChange() || Boolean(press),
      iconName: isBusy ? "loader-circle" : null,
      iconCls: isBusy ? "spin" : "",
      text: press?.stage === "checking" ? "Checking…" : isBusy ? "Saving…" : "Save",
    }),
    reuseButton(doc, h, reuseNode, key("cancel"), { className: "b-btn", disabled: isBusy, text: "Cancel", onclick: close }),
    form.pool
      ? reuseButton(doc, h, reuseNode, controlIdentityKey("reset-remove", { pool: form.pool }), {
          className: "b-btn b-ghost",
          disabled: !canSendChange() || Boolean(press),
          iconName: "trash-2",
          text: "Remove",
          onclick: () => void send([{ pool: form.pool, at: null }], expectedResetRemoved(column.pools.find(({ id }) => id === form.pool)), [key("add")]),
        })
      : null,
  ]);
  const el = reuseNode(key("form"), () => {
    const made = h("form", { class: "x-form", "aria-label": "Expected reset", novalidate: true });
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
  el._onSubmit = submit;
  el._onEscape = close;
  patchChildren(el, [fields, error, acts]);
  return el;
}
