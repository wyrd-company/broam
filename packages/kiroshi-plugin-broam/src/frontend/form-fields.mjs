// The fields that the forms to add and to edit a budget share: its share with a slider, its two switches,
// what kind of thing it covers, and what the chosen types of work used last week.
import { createProviderMark, patchChildren, patchWhenChanged, reuseButton, syncInputValue } from "./dom.mjs";
import { parsePercentInput, pct, round1, workTypeLabel } from "./format.mjs";

export const PLACES = "places";
export const WORK_TYPES = "work-types";

/** Whether a list of sources is one of work types. A budget covers these or places, never both. */
export const kindOfCovers = (covers) => (covers?.some(({ kind }) => kind === "work-type") ? WORK_TYPES : PLACES);

/** Turns a form to the other kind. Each kind keeps its list, and an epic belongs to the places. */
export function turnCovers(form, by) {
  if (form.by === by) return;
  form.kept ??= {};
  form.kept[form.by] = { covers: form.covers, owner: form.owner, product: form.product, plan: form.plan };
  const { covers = [], owner = null, product = null, plan = null } = form.kept[by] ?? {};
  form.by = by;
  form.covers = covers;
  if ("owner" in form) Object.assign(form, { owner, product, plan });
}

/** What a new budget is called while its name is empty: the epic that it is for, or the first thing that it covers. */
export function suggestedName(form, overview) {
  if (form.owner) return (overview?.planned ?? []).find((epic) => epic.owner === form.owner)?.name ?? "";
  const [first] = form.covers;
  if (!first) return "";
  if (first.kind === "work-type") return workTypeLabel(first["work-type"]);
  if (first.kind === "thread-group") return overview?.["thread-groups"]?.find(({ id }) => id === first["thread-group"])?.name ?? "";
  const workspace = overview?.workspaces?.find(({ id }) => id === first.workspace);
  return (first.kind === "workspace" ? workspace?.name : workspace?.projects.find(({ id }) => id === first.project)?.name) ?? "";
}
export const nameOf = (form, overview) => form.name.trim() || suggestedName(form, overview);

/** A share as a number and a slider, with the most that it can be. */
export function renderShareField(ctx, { id, focusId, fk, text, least, most, invalid, saysId, onText, onSlide }) {
  const { h, root, reuseNode } = ctx;
  const input = reuseNode(
    focusId,
    () => {
      const el = h("input", { id, "data-focus": focusId, type: "text", inputmode: "decimal", autocomplete: "off", "aria-describedby": `${id}-most ${saysId}` });
      el.addEventListener("input", (event) => el._onInput?.(event.currentTarget.value));
      return el;
    },
    (el) => {
      syncInputValue(root, el, text);
      if (invalid) el.setAttribute("aria-invalid", "true");
      else el.removeAttribute("aria-invalid");
      el._onInput = onText;
    },
  );
  const slider = reuseNode(
    `${focusId}-slider`,
    () => {
      const el = h("input", { type: "range", step: "1", "aria-label": "Share", "data-focus": `${focusId}-slider` });
      el.addEventListener("input", (event) => el._onInput?.(event.currentTarget.value));
      return el;
    },
    (el) => {
      el.min = String(Math.ceil(least));
      el.max = String(Math.max(Math.ceil(least), Math.floor(most)));
      const typed = parsePercentInput(text);
      const value = typed.ok ? typed.value : least;
      // The handle stands at the nearest full percent. The number says the tenths.
      if (Number(el.value) !== Math.round(value)) el.value = String(Math.round(value));
      el.setAttribute("aria-valuetext", pct(value));
      el.disabled = el.min === el.max;
      el._onInput = onSlide;
    },
  );
  const box = reuseNode(`share-box:${fk}`, () => h("span", { class: "b-field" }, input, h("span", { "aria-hidden": "true" }, "%")));
  patchChildren(box, [input, box.lastChild]);
  const free = reuseNode(`share-most:${fk}`, () => h("span", { id: `${id}-most`, class: "b-dim" }), (el) => {
    const words = `of ${pct(round1(most))} free`;
    if (el.textContent !== words) el.textContent = words;
  });
  const line = reuseNode(`share-line:${fk}`, () => h("div", { class: "f-share" }));
  patchChildren(line, [box, slider, free]);
  return line;
}

/** **Lends unused share** and **Never borrows**, saved with the rest of the form. */
export function renderFormSwitches(ctx, form, { fk, onChange }) {
  const { h, doc, reuseNode } = ctx;
  const one = (key, text) => reuseButton(doc, h, reuseNode, `form-${key}:${fk}`, {
    className: "b-switch",
    role: "switch",
    ariaChecked: String(form[key]),
    createChildren: () => h("i"),
    text,
    onclick: () => {
      form[key] = !form[key];
      onChange();
    },
  });
  const group = reuseNode(`form-switches:${fk}`, () => h("div", { class: "f-switches" }));
  patchChildren(group, [one("lends", "Lends unused share"), one("neverBorrows", "Never borrows")]);
  return group;
}

/** What the chosen types used in the last finished week, or nothing while no week is finished. */
export function renderLastWeek(ctx, form, { fk }) {
  const { h, reuseNode, state } = ctx;
  const all = state.overview?.["work-types"] ?? [];
  if (form.by !== WORK_TYPES || form.covers.length === 0 || !all.some((type) => type["last-week"].length > 0)) return null;
  const chosen = new Set(form.covers.map((source) => source["work-type"]));
  const used = new Map();
  for (const type of all) if (chosen.has(type["work-type"])) for (const { pool, used: part } of type["last-week"]) used.set(pool, (used.get(pool) ?? 0) + part);
  const pools = state.overview.division.pools.filter(({ inside }) => !inside);
  const rows = pools.map((pool) => [pool, pct(used.get(pool.id) ?? 0)]);
  return patchWhenChanged(reuseNode(`last-week:${fk}`, () => h("div", { class: "b-f f-seen" })), JSON.stringify(rows.map(([pool, value]) => [pool.id, pool.name, value])), () => [
    h("h3", null, "Used last week"),
    h("dl", null, rows.map(([pool, value]) => h("div", null, h("dt", null, createProviderMark(ctx.doc, pool.provider, 14), pool.name), h("dd", null, value)))),
  ]);
}
