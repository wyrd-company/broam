// Finished weeks, as each was settled. The head of a column answers for the provider, the rows for budgets, types of work or people.
import { createIcon, createProviderMark, patchChildren, patchWhenChanged, reuseButton } from "./dom.mjs";
import { formatDate, formatLongTime, pct } from "./format.mjs";

const WEEKS = 6;
export const REPORT_VIEWS = { budgets: "Budgets", "work-types": "Types of work", people: "People" };
/** Where a person is on the page. `seen` has the last answer of each view, so that going back to one shows it at once. */
export const startReport = () => ({ view: "budgets", back: 0, seen: {} });
/** What no person, type or budget is named for stands below those that are, in this order. */
const LAST = { "no-work-type": 1, scheduled: 1, nobody: 2 };
const ago = (back) => (back === 0 ? "Last week" : back === 1 ? "The week before" : `${back + 1} weeks ago`);
const isOld = (week) => week.reserve === null;
const has = (value) => (value ?? 0) > 0.05;

/** "3 to 10 March", or "28 February to 7 March", where the viewer is. */
export function weekDates({ "began-at": began, "ended-at": ended }, zone) {
  const [from, to] = [formatDate(began, zone), formatDate(ended, zone)];
  if (from === to) return to;
  const [day, month] = from.split(" ");
  return `${month === to.split(" ")[1] ? day : from} to ${to}`;
}

const keyOf = ({ kind, id }) => `${kind}:${id ?? ""}`;
const rowIn = (week, key) => week.rows.find((row) => keyOf(row) === key) ?? null;

/** Every row of every week in one order: budgets as Broam sends them, and the others by what they used last. */
export function reportRows(pools, view) {
  const rows = new Map();
  for (let back = 0; back < WEEKS; back += 1) {
    for (const { weeks } of pools) {
      for (const row of weeks[back]?.rows ?? []) {
        const key = keyOf(row);
        if (!rows.has(key)) rows.set(key, { key, kind: row.kind, id: row.id, name: row.name, product: row.product, used: Array(WEEKS).fill(0) });
        rows.get(key).used[back] += row.used;
      }
    }
  }
  const all = [...rows.values()];
  if (view === "budgets") {
    const isInside = (row) => row.product !== null && all.some(({ id }) => id === row.product);
    const tops = all.filter((row) => !isInside(row)).sort((one, other) => (one.id === "unassigned") - (other.id === "unassigned"));
    return tops.flatMap((top) => [top, ...all.filter((row) => isInside(row) && row.product === top.id).map((row) => ({ ...row, isInside: true }))]);
  }
  const tenths = (used) => Math.round(used * 10);
  const byUse = (one, other) => {
    const at = one.used.findIndex((used, back) => tenths(used) !== tenths(other.used[back]));
    return at === -1 ? 0 : other.used[at] - one.used[at];
  };
  return all.sort((one, other) => (LAST[one.kind] ?? 0) - (LAST[other.kind] ?? 0) || byUse(one, other));
}

/**
 * How high each part of a bar stands, from the bottom up. What the share paid for, what was lent and what expired fill it up
 * to the line of the share. Above that line is what the budget used beyond it.
 */
export function barParts({ used, share, borrowed, lent, expired, extra }) {
  const above = share == null ? 0 : Math.max(0, used - Math.max(0, share - (lent ?? 0) - (expired ?? 0)));
  const beside = share == null ? used : above;
  const paidExtra = Math.min(extra ?? 0, beside);
  const loan = Math.min(borrowed ?? 0, beside - paidExtra);
  const parts = [["used", used - above - (share == null ? paidExtra : 0)], ["lent", lent ?? 0], ["gone", expired ?? 0], ["used", above - paidExtra - loan], ["over", loan], ["extra", paidExtra]];
  return parts.filter(([, size]) => size > 0.049);
}

/** What a figure says beside what was used, in the words of the page. */
function notes(figure) {
  return [has(figure.borrowed) && `${pct(figure.borrowed)} borrowed`, has(figure.extra) && `${pct(figure.extra)} extra usage`, has(figure.lent) && `${pct(figure.lent)} lent`, has(figure.expired) && `${pct(figure.expired)} expired`, figure.note].filter(Boolean);
}
const says = (figure) => (figure.unknown ? "not known" : figure.none ? "nothing used" : [`${pct(figure.used)} used${figure.share == null ? "" : ` of ${pct(figure.share)}`}`, ...notes(figure)].join(", "));

/** What a row had in a week. Broam leaves a row out that used nothing and had no share. */
function figureOf(week, { key, kind }) {
  // Before 0.2.0, nobody wrote down what was scheduled, and it is in the row below.
  if (kind === "scheduled" && isOld(week)) return { unknown: true };
  const row = rowIn(week, key);
  if (!row) return { none: true };
  return kind === "nobody" && isOld(week) ? { ...row, note: "scheduled work included" } : row;
}
const headOf = (week) => ({ used: week.used, expired: week.expired });
const reserveOf = ({ reserve }) => (reserve === null ? { unknown: true } : { used: Math.max(0, reserve.share - reserve.left), share: reserve.share, expired: reserve.left });
const elsewhereOf = ({ elsewhere }) => (elsewhere === null ? { unknown: true } : { used: elsewhere });
const beforeOf = (week) => ({ used: week["before-measuring"] });

/** What the weeks of a view have that came before Broam wrote it down. */
const unknownOf = { budgets: "Shares, loans and extra usage not known", "work-types": "Extra usage not known", people: "Extra usage and scheduled work not known" };

/** Six weeks as columns, the newest at the right. Pressing one is a shortcut for the two buttons at the top, which also work by keyboard. */
function renderWeeks(ctx, { weeks, get, scale, big = false }) {
  const { h, state } = ctx;
  const columns = Array.from({ length: WEEKS }, (_, index) => {
    const back = WEEKS - 1 - index, week = weeks[back];
    if (!week) return h("span", { class: "h-week" });
    const figure = get(week);
    const column = h("span", { class: "h-col" });
    if (figure.none || figure.unknown || figure.used === 0 && figure.share == null) column.classList.add(figure.unknown ? "h-unknown" : "h-none");
    else {
      const size = (value) => `${Math.min(100, Math.max(0, (100 * value) / scale)).toFixed(2)}%`;
      let from = 0;
      for (const [kind, height] of barParts(figure)) {
        column.append(h("i", { class: `h-${kind}`, style: `inset-block-end:${size(from)};block-size:${size(height)}` }));
        from += height;
      }
      if (figure.share != null) column.append(h("b", { style: `inset-block-end:${size(figure.share)}` }));
    }
    return h("span", { class: "h-week h-press", "data-back": back, "data-chosen": back === state.report.back, title: `${weekDates(week)}: ${says(figure)}`, onclick: () => chooseWeek(ctx, back) }, column);
  });
  const label = weeks.slice(0, WEEKS).map((week) => `${weekDates(week)}: ${says(get(week))}`).join(". ");
  return h("div", { class: `h-weeks${big ? " h-big" : ""}`, role: "img", "aria-label": `${label}.` }, columns);
}

function renderText({ h }, figure) {
  if (figure.unknown) return h("span", { class: "h-text b-dim" }, "Not known");
  if (figure.none) return h("span", { class: "h-text b-dim" }, h("span", { "aria-hidden": "true" }, "–"), h("span", { class: "b-sr" }, "Nothing used"));
  return h("span", { class: "h-text" }, h("strong", null, pct(figure.used)), figure.share == null ? null : h("span", { class: "h-of b-dim" }, ` of ${pct(figure.share)}`), notes(figure).map((text) => h("span", { class: "h-note b-dim" }, text)));
}

/** What the full height of a cell's bars stands for: `most` of the view, or when a week has a share, enough for a loan above it. */
function scaleOf(figures, most) {
  const share = Math.max(0, ...figures.map((one) => one.share ?? 0));
  if (share === 0) return most;
  const heights = figures.filter(({ used }) => used !== undefined).map((one) => barParts(one).reduce((sum, [, size]) => sum + size, 0));
  return Math.max(share * 1.6, ...heights);
}

function renderTable(ctx, pools) {
  const { h, doc, state } = ctx;
  const { view, back } = state.report;
  const rows = reportRows(pools, view).map((row) => ({ ...row, get: (week) => figureOf(week, row) }));
  const every = pools.flatMap(({ weeks }) => weeks);
  if (view === "budgets" && every.some(({ reserve }) => has(reserve?.share))) rows.push({ key: "reserve", name: "Reserve", quiet: true, plain: true, get: reserveOf });
  if (every.some(({ elsewhere }) => elsewhere === null || elsewhere > 0)) rows.push({ key: "elsewhere", name: "Used elsewhere", quiet: true, get: elsewhereOf });
  if (every.some((week) => week["before-measuring"] > 0)) rows.push({ key: "before", name: "Used before measuring", quiet: true, get: beforeOf });
  const most = Math.max(1, ...rows.filter(({ plain }) => !plain).flatMap(({ get }) => every.map((week) => get(week).used ?? 0)));
  const provider = (pool, size) => [createProviderMark(doc, pool.provider, size), h("span", null, pool.name)];

  const head = h("div", { role: "row", class: "h-row h-heads" }, h("div", { role: "columnheader" }, h("span", { class: "b-sr" }, { budgets: "Budget", "work-types": "Type of work", people: "Person" }[view])),
    pools.map(({ pool, weeks, "resets-at": resets }) => {
      const week = weeks[back];
      return h("div", { role: "columnheader", class: "h-cell" }, h("span", { class: "h-prov" }, provider(pool, 16)),
        h("span", { class: "h-dates" }, week ? weekDates(week) : weeks.length ? "Not measured" : firstWeek(resets)),
        weeks.length ? h("div", { class: "h-pair" }, renderWeeks(ctx, { weeks, get: headOf, scale: 100, big: true }),
          week ? renderText(ctx, { ...headOf(week), note: isOld(week) ? unknownOf[view] : null }) : null) : null);
    }));
  const body = rows.map((row) => h("div", { role: "row", class: `h-row${row.isInside ? " h-sub" : ""}${row.quiet ? " h-quiet" : ""}`, "data-row": row.key }, h("div", { role: "rowheader", class: "h-name" }, row.name),
    pools.map(({ pool, weeks }) => {
      const week = weeks[back];
      return h("div", { role: "cell", class: "h-cell" }, weeks.length ? [h("span", { class: "h-prov h-small", "aria-hidden": "true" }, provider(pool, 14)),
        h("div", { class: "h-pair" }, row.plain ? h("div", { class: "h-blank" }) : renderWeeks(ctx, { weeks, get: row.get, scale: scaleOf(weeks.map(row.get), most) }), week ? renderText(ctx, row.get(week)) : null)] : null);
    })));
  return [head, ...body];
}

const firstWeek = (resets) => (resets ? `First week ends ${formatLongTime(resets)}` : "Week not begun");

/** Nothing to look back at yet: when there will be, for each provider. */
function renderNone(ctx, pools) {
  const { h, doc, reuseNode } = ctx;
  return patchWhenChanged(reuseNode("report-none", () => h("section", { class: "h-first" })), JSON.stringify(pools), () => [
    h("h2", null, "No finished week"),
    pools.length ? h("ul", null, pools.map(({ pool, "resets-at": resets }) => h("li", null, h("span", { class: "h-prov" }, createProviderMark(doc, pool.provider, 16), h("span", null, pool.name)), h("span", { class: "b-dim" }, firstWeek(resets))))) : null,
  ]);
}

function chooseWeek(ctx, back) {
  ctx.state.report.back = back;
  ctx.render();
}

/** Shows another view: what was last seen of it at once, and then what Broam says. */
function chooseView(ctx, view) {
  const { state } = ctx;
  if (state.report.view === view) return;
  state.report.view = view;
  state.overview = state.report.seen[view] ?? null;
  ctx.render();
  void ctx.loadOverview();
}

function renderHead(ctx, pools, count) {
  const { h, doc, reuseNode, state } = ctx;
  const { view, back } = state.report;
  const views = reuseNode("report-views", () => h("div", { class: "h-views", role: "group", "aria-label": "Rows" }));
  patchChildren(views, Object.entries(REPORT_VIEWS).map(([id, text]) => reuseButton(doc, h, reuseNode, `report-${id}`, { className: "", text, ariaPressed: String(id === view), onclick: () => chooseView(ctx, id) })));
  // A button that turned off would lose the focus, so at an end it only stops doing anything.
  const step = (key, name, to, icon) => {
    const isEnd = to < 0 || to >= count;
    return reuseButton(doc, h, reuseNode, `report-${key}`, { className: "h-go", ariaLabel: name, ariaDisabled: isEnd, createChildren: () => createIcon(doc, icon), onclick: () => { if (!isEnd) chooseWeek(ctx, to); } });
  };
  const week = reuseNode("report-week", () => h("span", { role: "status" }), (el) => { if (el.textContent !== ago(back)) el.textContent = ago(back); });
  const steps = reuseNode("report-steps", () => h("span", { class: "h-step" }));
  patchChildren(steps, [step("before", "Week before", back + 1, "chevron-right"), week, step("after", "Week after", back - 1, "chevron-right")]);
  const rows = (pools ?? []).flatMap(({ weeks }) => weeks.flatMap((one) => one.rows));
  const isShared = view === "budgets" && rows.some(({ share }) => share !== null);
  const key = [["used", "Used"], ...(isShared ? [["over", "Borrowed"], ["lent", "Lent"]] : []), ...(rows.some(({ extra }) => has(extra)) ? [["extra", "Extra usage"]] : []), ["gone", "Expired"]];
  const legend = patchWhenChanged(reuseNode("report-key", () => h("ul", { class: "h-key", "aria-label": "Key" })), JSON.stringify(key), () => key.map(([kind, text]) => h("li", null, h("i", { class: `h-${kind}` }), text)));
  const head = reuseNode("report-head", () => h("div", { class: "h-head" }));
  patchChildren(head, [views, pools ? steps : null, pools ? legend : null]);
  return head;
}

const skeleton = (h) => h("div", { class: "h-load", role: "status", "aria-label": "Loading finished weeks" }, Array.from({ length: 5 }, () => h("i", { class: "b-skel" })));

export function renderReporting(ctx) {
  const { h, reuseNode, state } = ctx;
  const { report, overview, loading } = state;
  const wait = loading && !overview ? skeleton(h) : null;
  // Until there is an answer, nobody knows whether there is a finished week to choose.
  if (!overview) return Object.keys(report.seen).length ? [renderHead(ctx, null, 0), wait] : [wait];
  const { pools } = overview;
  const count = Math.min(WEEKS, Math.max(0, ...pools.map(({ weeks }) => weeks.length)));
  if (count === 0) return [renderNone(ctx, pools)];
  report.back = Math.min(report.back, count - 1);
  const table = reuseNode("report-table", () => h("div", { class: "h-table", role: "table", "aria-label": "Finished weeks" }));
  table.style.setProperty("--pools", pools.length);
  patchWhenChanged(table, JSON.stringify([report.view, report.back, pools]), () => renderTable(ctx, pools));
  return [renderHead(ctx, pools, count), table];
}

export const REPORT_STYLES = `
/* Reporting */
.broam { --h-lent: color-mix(in srgb, var(--foreground) 36%, var(--background)); --h-gone: color-mix(in srgb, var(--foreground) 11%, var(--background)); }
.h-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; min-block-size: 30px; margin-block-end: 12px; }
.h-views { display: inline-flex; padding: 2px; border-radius: 9px; background: color-mix(in srgb, var(--foreground) 7%, transparent); }
.h-views button { min-block-size: 26px; padding-inline: 10px; border-radius: 7px; font-size: 13px; font-weight: 500; white-space: nowrap; color: var(--muted-foreground); cursor: pointer; }
.h-views [aria-pressed="true"] { background: var(--background); color: var(--foreground); box-shadow: 0 0 0 1px var(--border), 0 1px 2px rgb(0 0 0 / 12%); }
.h-step { display: inline-flex; align-items: center; gap: 2px; font-weight: 500; }
.h-step > span { min-inline-size: 108px; text-align: center; }
.h-go { display: grid; place-items: center; inline-size: 28px; block-size: 28px; border-radius: 7px; color: var(--muted-foreground); cursor: pointer; }
.h-go:first-child .i { rotate: 180deg; }
.h-go:hover:not([aria-disabled]) { background: color-mix(in srgb, var(--foreground) 6%, transparent); color: var(--foreground); }
.h-go[aria-disabled] { opacity: .35; cursor: default; }
.broam .h-key { display: flex; flex-wrap: wrap; margin-inline-start: auto; gap: 4px 16px; font-size: 13px; color: var(--muted-foreground); }
.h-key li { display: inline-flex; align-items: center; gap: 6px; }
.h-key i { inline-size: 11px; block-size: 11px; border-radius: 2px; }
.h-key .h-gone { box-shadow: inset 0 0 0 1px var(--b-edge); }
.h-used { background: var(--b-ink); }
.h-lent { background: var(--h-lent); }
.h-gone { background: var(--h-gone); }
.h-over { background: repeating-linear-gradient(135deg, var(--foreground) 0 2px, var(--b-soft) 2px 4px); }
.h-extra { background: radial-gradient(circle, var(--foreground) 1px, transparent 1.3px) 0 0 / 4px 4px, var(--b-soft); }
.h-row { display: grid; grid-template-columns: 230px repeat(var(--pools), minmax(0, 1fr)); gap: 0 28px; align-items: center; padding-block: 10px; border-block-start: 1px solid var(--border); }
.h-heads { border: 0; align-items: start; padding-block: 6px 14px; }
.h-sub { border-block-start-color: transparent; }
.h-name { font-weight: 500; min-inline-size: 0; }
.h-sub .h-name { padding-inline-start: 18px; }
.h-quiet { font-size: 13px; }
.h-quiet :is(.h-name, strong) { font-weight: 400; color: var(--muted-foreground); }
.h-cell { min-inline-size: 0; }
.h-prov { display: flex; align-items: center; gap: 7px; font-weight: 600; }
.h-small { display: none; }
.h-dates { display: block; font-size: 12px; line-height: 17px; color: var(--muted-foreground); }
.h-pair { display: flex; align-items: center; gap: 16px; }
.h-heads .h-pair { align-items: flex-end; margin-block-start: 10px; }
.h-text { min-inline-size: 0; font-size: 12px; line-height: 17px; font-variant-numeric: tabular-nums; }
.h-text strong { font-size: 14px; line-height: 20px; font-weight: 500; }
.h-heads .h-text strong { font-weight: 600; }
.h-note { display: block; }
.h-weeks { --week: 22px; --between: 2px; display: flex; flex: none; block-size: 58px; }
.h-big { block-size: 84px; }
.h-blank { flex: none; inline-size: 132px; }
.h-week { inline-size: var(--week); padding-inline: var(--between); }
.h-press { cursor: pointer; }
.h-col { position: relative; display: block; block-size: 100%; opacity: .6; }
:is([data-chosen], .h-press:hover) .h-col { opacity: 1; }
.h-col > i { position: absolute; inset-inline: 0; border-radius: 1px; border-block-start: 1px solid var(--background); background-clip: padding-box; }
/* However little it is, it is seen. */
.h-col > i:first-child { min-block-size: 2px; }
.h-col > b { position: absolute; inset-inline: calc(-1 * var(--between)); block-size: 2px; background: var(--foreground); }
.h-none { border-block-end: 1px solid var(--h-gone); }
.h-big [data-chosen] { box-shadow: 0 4px var(--background), 0 6px var(--foreground); }
.h-first { display: grid; gap: 12px; padding-block-start: 6px; }
.h-first li { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 4px 28px; padding-block: 10px; border-block-start: 1px solid var(--border); }
.h-load { display: grid; gap: 14px; }
.h-load .b-skel { block-size: 58px; margin: 0; }
@container page (width <= 1100px) {
  .h-row { grid-template-columns: 150px repeat(var(--pools), minmax(0, 1fr)); gap: 0 18px; }
  .h-weeks { --week: 14px; --between: 1px; }
  .h-blank { inline-size: 84px; }
  .h-pair { gap: 10px; }
}
@container page (width <= 860px) {
  .h-row { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 18px; align-items: start; }
  .h-row > :first-child { grid-column: 1 / -1; }
  .h-heads > :first-child { display: none; }
  .h-small { display: flex; font-size: 12px; font-weight: 400; color: var(--muted-foreground); margin-block-end: 4px; }
}
@container page (width <= 640px) {
  .h-views button { padding-inline: 6px; font-size: 12px; min-block-size: 32px; }
  .h-go { inline-size: 32px; block-size: 32px; }
  .broam .h-key { margin-inline-start: 0; }
  .h-weeks { --week: 12px; }
  .h-blank { inline-size: 72px; }
  .h-pair { gap: 8px; }
  .h-heads .h-prov { gap: 5px; font-size: 12.5px; }
  .h-first li { grid-template-columns: minmax(0, 1fr); }
}
@media (forced-colors: active) {
  .h-col > i, .h-key i { forced-color-adjust: none; }
}
`;
