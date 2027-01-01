import { forecastEnd, insideFirst, partOfWeek, shareWarning } from "./providers.mjs";
// Table and phone cards of budgets, provider cells, mini bars, expanded budget details
// (epic course, lending switch, loan breakdown, held list for budget), reserve, and used elsewhere.
import { renderShareControl } from "./bar.mjs";
import { controlIdentityKey, createIcon, createProviderMark, patchChildren, patchWhenChanged, reuseButton } from "./dom.mjs";
import { andList, formatShortDay, formatShortTime, fullName, pct, poolNameById, round1, targetKey, workTypeLabel } from "./format.mjs";
import { renderFinishButton, renderFinished } from "./finished.mjs";
import { renderAddBudget, renderSays } from "./forms.mjs";
import { renderHeldList, renderOverrides } from "./lists.mjs";
import { describeState } from "./status.mjs";

/** What a part of an epic's use is called: its type of work, or "None" as in the thread's details. */
const partLabel = ({ "work-type": type }) => workTypeLabel(type) || "None";

export function renderMini(h, { used, share, forecast, line, borrowed }) {
  const widthPct = (value) => (share > 0 ? Math.min(100, (100 * value) / share) : value > 0 ? 100 : 0);
  return h(
    "span",
    { class: "b-mini" },
    forecast !== null && forecast !== undefined ? h("i", { class: "b-mini-f", style: `inline-size:${widthPct(forecast)}%` }) : null,
    h("i", { style: `inline-size:${widthPct(used)}%` }),
    line !== null && line !== undefined && share > 0
      ? h("b", { style: `inset-inline-start:clamp(1px, ${Math.min(100, (100 * line) / share)}%, calc(100% - 1px))` })
      : null,
    borrowed > 0 && share > 0 ? h("u", { style: `inline-size:max(5px, ${(100 * borrowed) / share}%)` }) : null,
  );
}

export function renderSliceStatus(ctx, slice) {
  const { doc, h, getEnforcementMode } = ctx;
  if (!slice) return null;
  const { badge } = describeState("budget", slice, getEnforcementMode());
  if (!badge) return null;
  return h("span", { class: `b-state b-${badge.tone}` }, createIcon(doc, badge.icon, badge.iconCls ?? ""), badge.text);
}

export function spokenSlice(slice, mode = "confirmed", unit = "") {
  return describeState("budget", slice, mode, { unit }).spoken;
}

function renderCourse(ctx, budget, division) {
  const { doc, h, reuseNode, getEnforcementMode, mutationsDisabled, startTypingShare } = ctx;
  const mode = getEnforcementMode();
  const pools = division.pools ?? [];
  const estimate = budget.estimate;
  const entries = pools.map((pool) => {
    const bp = budget.pools.find((x) => x.pool === pool.id);
    const estimatePool = estimate?.pools.find((ep) => ep.pool === pool.id);
    const estPool = estimatePool && { ...displayAmounts(pool, estimatePool, ["needs", "estimated", "short", "still-needs"]),
      used: estimatePool.used.map((part) => displayAmounts(pool, part, ["used"])) };
    return { pool, slice: bp && displaySlice(pool, bp.own), estPool };
  });

  const maxScale =
    Math.max(
      1,
      ...entries.map(({ slice, estPool }) => {
        if (!slice) return 1;
        const heading = estPool ? Math.max(slice.used + estPool["still-needs"], estPool.estimated) : slice.forecast ?? slice.used;
        return Math.max(slice.share, slice.used, Math.min(heading, Math.max(slice.share * 1.5, slice.used)));
      }),
    ) * 1.02;
  const widthOf = (n) => `${Math.min(100, (100 * Math.max(0, n)) / maxScale)}%`;
  const budgetNameById = (id) => division.budgets.find((b) => b.id === id)?.name ?? id;

  const nodes = [];
  if (estimate) {
    if (estimate.pools.length === 0) nodes.push(reuseNode(`course-unknown:${budget.id}`, () => h("p", { class: "b-dim" }, "Not enough data for its estimate")));
    const tasksText = estimate.tasks !== null ? `${estimate["finished-tasks"]} of ${estimate.tasks} tasks done` : null;
    const offer = estimate["offers-share"];
    if (tasksText || offer !== null) {
      const offerP = reuseNode(`course-offer:${budget.id}`, () => h("p", { class: "b-inline" }));
      const tasksSpan = tasksText
        ? reuseNode(`course-tasks:${budget.id}`, () => h("span"), (el) => {
            if (el.textContent !== tasksText) el.textContent = tasksText;
          })
        : null;
      const raiseBtn =
        offer !== null
          ? reuseButton(doc, h, reuseNode, controlIdentityKey("course-raise", { budget: budget.id, share: offer }), {
              className: "b-link b-strong",
              focusId: null,
              disabled: mutationsDisabled(),
              text: `Raise to ${pct(offer)}`,
              onclick: () => startTypingShare({ kind: "budget", budget: budget.id }, "row", null, String(offer)),
            })
          : null;
      patchChildren(offerP, [tasksSpan, raiseBtn]);
      nodes.push(offerP);
    }
  }

  for (const { pool, slice, estPool } of entries) {
    if (!slice) continue;
    const nowSummary = (() => {
      if (estPool) {
        // What it needs this week, used and still needed, is what its share is for. The whole estimate can have had work in weeks before.
        const { needs, short, estimated } = estPool;
        const says = [`Needs ${pct(needs)} this week${short > 0 ? `, ${pct(short)} more than its share` : ""}`];
        const course = slice.forecast === null ? null : Math.max(Math.round(slice.forecast), slice.used);
        if (course !== null && course < needs) says.push(`On course for ${pct(course)} by ${pool["plan-until"] ? formatShortDay(pool["plan-until"]) : "the reset"}`);
        if (estimated !== needs) says.push(`Estimate ${pct(estimated)}`);
        return says.join(". ");
      }
      if (slice.forecast === null) return null;
      if (slice["runs-out-at"]) return `Runs out ${formatShortTime(slice["runs-out-at"])}`;
      if (slice.state === "closed") return null;
      if (slice.leaves !== null && slice.leaves > 0) return `Leaves ${pct(Math.round(slice.leaves))}`;
      return null;
    })();

    const loanParts = [];
    if (slice.loan) {
      if (slice.loan.borrowed > 0) {
        if (slice.loan.from?.length > 0) {
          const fromText = andList(slice.loan.from.map((f) => `${budgetNameById(f.budget)} ${pct(f.lent)}`));
          loanParts.push(`Borrowed ${pct(slice.loan.borrowed)}: ${fromText}`);
        } else {
          loanParts.push(`Borrowed ${pct(slice.loan.borrowed)}`);
        }
      }
      if (slice.loan["open-now"] > 0 || slice.loan["by-the-reset"] > 0) {
        const resetDay = pool["plan-until"] ? formatShortDay(pool["plan-until"]) : "reset";
        loanParts.push(`${pct(slice.loan["open-now"])} open now, about ${pct(slice.loan["by-the-reset"])} by ${resetDay}`);
      }
    }
    if (slice.lent > 0) loanParts.push(`Lent ${pct(slice.lent)}`);
    if (slice["back-from-reserve"] > 0 && slice["runs-out-at"]) {
      loanParts.push(`Reserve covers ${pct(slice["back-from-reserve"])}`);
    }

    const workParts = estPool?.used?.length ? estPool.used : null;
    const forecastExtra = estPool ? estPool["still-needs"] : slice.forecast !== null && slice.forecast > slice.used ? Math.min(slice.forecast, maxScale) - slice.used : 0;

    const estSig = JSON.stringify([pool.provider, pool.name, slice, estPool, maxScale, mode, nowSummary, loanParts]);
    nodes.push(
      patchWhenChanged(reuseNode(`course-est:${budget.id}:${pool.id}`, () => h("div", { class: "b-est" })), estSig, () => [
        h(
          "div",
          { class: "b-est-top" },
          createProviderMark(doc, pool.provider, 16),
          h("b", null, pool.name),
          h("span", { class: "b-num" }, `${round1(slice.used)} of ${pct(slice.share)}`),
          nowSummary ? h("span", { class: "b-dim" }, nowSummary) : null,
          slice.state === "closed" || slice.state === "narrowed" ? renderSliceStatus(ctx, slice) : null,
        ),
        h(
          "div",
          {
            class: "b-est-bar",
            role: "img",
            "aria-label": `${fullName(pool)}: ${spokenSlice(slice, mode)}`,
            title: slice.line !== null ? `Even pace ${pct(slice.line)}` : null,
          },
          h("i", { class: "b-est-track", style: `inline-size:${widthOf(slice.share)}` }),
          workParts
            ? workParts.map((part, idx) =>
                h("i", { class: `b-p${Math.min(idx + 1, 3)}`, style: `inline-size:${widthOf(part.used)}`, title: `${partLabel(part)} ${pct(part.used)}` }),
              )
            : h("i", { class: "b-p1", style: `inline-size:${widthOf(slice.used)}` }),
          forecastExtra > 0 ? h("i", { class: "b-p4", style: `inline-size:${widthOf(forecastExtra)}` }) : null,
          slice.line !== null ? h("b", { style: `inset-inline-start:max(1px, ${widthOf(slice.line)})` }) : null,
          h("s", { style: `inset-inline-start:${widthOf(slice.share)}` }),
        ),
        workParts
          ? h(
              "ul",
              { class: "b-key" },
              workParts.map((part, idx) => h("li", null, h("i", { class: `b-p${Math.min(idx + 1, 3)}` }), `${partLabel(part)} `, h("b", null, pct(part.used)))),
              estPool["still-needs"] > 0 ? h("li", null, h("i", { class: "b-p4" }), "Still needed ", h("b", null, pct(estPool["still-needs"]))) : null,
            )
          : null,
        loanParts.length > 0 ? h("p", { class: "b-loan" }, loanParts.map((text) => h("span", null, text))) : null,
      ]),
    );
  }
  const courseEl = reuseNode(`course:${budget.id}`, () => h("div", { class: "b-course" }));
  patchChildren(courseEl, nodes);
  return courseEl;
}

/** The two switches of a budget. Each is saved by itself. */
const SWITCHES = [
  { field: "lends", key: "lends", text: "Lends unused share", on: "lends unused share", off: "keeps its share" },
  { field: "never-borrows", key: "borrows", text: "Never borrows", on: "never borrows", off: "can borrow" },
];

function renderSwitch(ctx, budget, { field, key, text, on, off }) {
  const { doc, h, reuseNode, state, hasOpenPress, mutationsDisabled, startPress, revisionForPress } = ctx;
  const busy = hasOpenPress(`${key}-${budget.id}`);
  const next = !budget[field];
  const payload = { revision: revisionForPress({ scope: "division" }), budget: budget.id, [field]: next };
  const label = `${budget.name}: ${next ? on : off}`;
  return reuseButton(doc, h, reuseNode, controlIdentityKey(key, payload), {
    className: "b-switch",
    role: "switch",
    attrs: { "data-action": key, "data-budget-id": budget.id },
    ariaChecked: String(Boolean(budget[field])),
    disabled: mutationsDisabled() || busy || Boolean(state.editForm || state.addForm),
    createChildren: () => h("i"),
    text,
    onclick: () => {
      state.detailError = null;
      const fails = (message) => {
        state.detailError = { budgetId: budget.id, message };
      };
      void startPress({
        scopeKey: `${key}-${budget.id}`,
        action: "lending.save",
        payload,
        label,
        summary: label,
        onRefused: (refused) => fails(refused.message),
        onLocalError: fails,
      });
    },
  });
}

function renderDetail(ctx, budget, division) {
  const { doc, h, reuseNode, state, getEnforcementMode, mutationsDisabled, openEditForm } = ctx;
  const overview = state.overview;
  const mode = getEnforcementMode();
  const parent = budget.product ? division.budgets.find((b) => b.id === budget.product) : null;
  const row = state.rows.get(budget.id);
  const data = row?.data;
  const loose = budget.id === "unassigned";
  const coversWords = loose ? "" : andList((data?.covers ?? []).map((c) => c.name + (c.environment ? " on " + c.environment : "")));
  const narrowedPools =
    mode === "confirmed"
      ? division.pools.filter((p) => budget.pools.find((bp) => bp.pool === p.id)?.own?.state === "narrowed")
      : [];
  const hasEpics = division.budgets.some((b) => b.product === budget.id);
  const held = mode === "not-applied" ? [] : data?.["held-threads"] ?? [];

  const editBtn = loose || state.editForm || state.addForm ? null : reuseButton(doc, h, reuseNode, `edit-btn-${budget.id}`, {
    disabled: mutationsDisabled() || !data || !!row.error,
    iconName: "pencil",
    text: "Edit budget",
    onclick: () => openEditForm(budget),
  });

  const finishBtn = budget.id.includes("/")
    ? renderFinishButton(ctx, {
        epic: budget.id,
        name: budget.name,
        onRefused: (message) => {
          state.detailError = { budgetId: budget.id, message };
        },
      })
    : null;

  const acts = reuseNode(`detail-acts:${budget.id}`, () => h("div", { class: "b-acts" }));
  patchChildren(acts, [...SWITCHES.map((one) => renderSwitch(ctx, budget, one)), finishBtn, editBtn]);

  const top = reuseNode(`detail-top:${budget.id}`, () => h("div", { class: "b-detail-top" }, h("p", { class: "b-dim" })));
  const dimP = top.firstChild;
  const descText = `${parent ? `In ${parent.name}. ` : ""}${coversWords ? `Covers ${coversWords}` : ""}`;
  if (dimP.textContent !== descText) dimP.textContent = descText;
  patchChildren(top, [dimP, acts]);

  const heldWrap = held.length > 0 ? reuseNode(`detail-held:${budget.id}`, () => h("div", null, h("h3", null, "Held threads"))) : null;
  if (heldWrap) patchChildren(heldWrap, [heldWrap.firstChild, renderHeldList(ctx, held, `budget:${budget.id}`)]);

  const narrowedEl =
    narrowedPools.length > 0
      ? reuseNode(`detail-narrowed:${budget.id}`, () => h("p", { class: "b-line b-warning" }, createIcon(doc, "gauge"), h("span")), (el) => {
          const text = `${andList(narrowedPools.map((p) => p.name))}: furthest ahead of its line, automation one at a time`;
          if (el.children[1].textContent !== text) el.children[1].textContent = text;
        })
      : null;
  const errEl =
    state.detailError?.budgetId === budget.id
      ? reuseNode(`detail-err:${budget.id}`, () => h("p", { class: "b-error", role: "alert" }), (el) => {
          if (el.textContent !== state.detailError.message) el.textContent = state.detailError.message;
        })
      : null;
  const detail = reuseNode(`detail:${budget.id}`, () => h("div", { class: "b-detail" }));
  const finished = renderFinished(ctx, (key, { lead, body, actions }) => {
    const line = reuseNode(key, () => h("div", { class: "b-inline b-finished" }));
    patchChildren(line, [h("p", null, lead, body), ...actions]);
    return line;
  }, data?.finished ?? []);
  patchChildren(detail, [top, narrowedEl, errEl,
    loose ? renderProjects(ctx, row, false) : rowStatus(ctx, budget.id, row),
    hasEpics ? reuseNode("else:" + budget.id, () => h("h3"), (el) => { el.textContent = "Everything else in " + budget.name; }) : null,
    hasEpics || budget.estimate || budget.pools.some((bp) => bp.own.loan || bp.own.lent) ? renderCourse(ctx, budget, division) : null,
    heldWrap, renderOverrides(ctx, data?.["extra-usage"] ?? [], budget.id),
    finished.length ? h("h3", null, "Finished epics") : null, ...finished]);
  return detail;
}

export function renderProjectRow(ctx, ws, project, firstRun) {
  const { doc, h, reuseNode, state, mutationsDisabled, openAddForm } = ctx;
  const key = `project:${ws.id}/${project.id}`;
  const li = reuseNode(`proj-row:${ws.id}/${project.id}`, () => h("li"));
  if (state.addForm?.key === key) {
    li.className = "b-adding";
    patchChildren(li, [renderAddBudget(ctx)]);
    return li;
  }
  li.className = "";
  const pools = state.overview.division.pools;
  const usedOn = (poolId) => project.used.find((u) => u.pool === poolId)?.used ?? 0;
  const growEl = reuseNode(`proj-grow:${ws.id}/${project.id}`, () => h("span", { class: "b-grow" }, h("b"), h("span", { class: "b-dim" })), (el) => {
    if (el.children[0].textContent !== project.name) el.children[0].textContent = project.name;
    const onText = `on ${ws.name}`;
    if (el.children[1].textContent !== onText) el.children[1].textContent = onText;
  });
  const usesSig = JSON.stringify(pools.map((p) => [p.id, p.provider, usedOn(p.id)]));
  const usesEl = reuseNode(`proj-uses:${ws.id}/${project.id}`, () => h("span", { class: "b-uses" }), (el) => {
    if (el._sig !== usesSig) {
      el._sig = usesSig;
      patchChildren(
        el,
        pools.map((pool) => h("span", null, createProviderMark(doc, pool.provider, 14), usedOn(pool.id) > 0 ? pct(partOfWeek(pool, usedOn(pool.id))) : "–")),
      );
    }
  });
  const addBtn = reuseButton(doc, h, reuseNode, `add-proj-${ws.id}-${project.id}`, {
    text: "Add budget",
    disabled: mutationsDisabled(),
    ariaLabel: `Add a budget for ${project.name}`,
    onclick: () =>
      openAddForm({
        key,
        name: project.name,
        covers: [{ kind: "project", workspace: ws.id, project: project.id }],
        first: firstRun,
      }),
  });
  patchChildren(li, [growEl, usesEl, addBtn]);
  return li;
}

function rowStatus(ctx, id, row) {
  const { h, doc, reuseNode } = ctx;
  if (row?.error) return h("div", { role: "alert" }, row.error, " ",
    reuseButton(doc, h, reuseNode, "retry-row:" + id, { text: "Retry", onclick: () => ctx.loadRow(id) }));
  return row?.data ? null : h("span", { role: "status" }, "Loading budget…");
}

export function renderProjects(ctx, row, first) {
  const { h, reuseNode } = ctx;
  const list = reuseNode("loose-projects", () => h("ul", { class: "b-list b-projects" }));
  const projects = (row?.data?.covers ?? []).filter(({ source }) => source.kind === "project");
  patchChildren(list, projects.map(({ source, name, environment, used }) =>
    renderProjectRow(ctx, { id: source.workspace, name: environment }, { id: source.project, name, used }, first)));
  return [rowStatus(ctx, "unassigned", row), list];
}

function displayAmounts(pool, record, names) {
  const result = { ...record };
  for (const key of names) result[key] = partOfWeek(pool, record[key]);
  return result;
}

function displaySlice(pool, own) {
  const slice = displayAmounts(pool, own, ["used", "share", "line", "forecast", "lent", "leaves", "back-from-reserve"]);
  if (own.loan) {
    slice.loan = displayAmounts(pool, own.loan, ["borrowed", "open-now", "by-the-reset"]);
    slice.loan.from = own.loan.from?.map((item) => displayAmounts(pool, item, ["lent"]));
  }
  return slice;
}

function renderBudgetCell(ctx, budget, pool, column, open) {
  const { h, reuseNode, getEnforcementMode } = ctx;
  const bp = budget.pools.find((one) => one.pool === pool.id);
  if (!bp) return null;
  const mode = getEnforcementMode();
  const expanded = column.open || open;
  const hot = mode === "confirmed" && shareWarning(pool, bp.own);
  const slice = displaySlice(pool, bp.own);
  const label = pool.inside ? pool.name.replace(column.name + " ", "") : column.groups.length > 1 ? pool.name : null;
  const share = partOfWeek(pool, bp.share);
  const used = partOfWeek(pool, bp.used);
  const forecast = partOfWeek(pool, bp.forecast);
  const outlook = forecast == null ? "Not enough data" : pct(forecast) + forecastEnd(pool);
  const unit = pool.inside?.part ? " of " + column.name + "’s week" : pool.inside ? " of its own limit" : "";
  const cell = reuseNode("cell:" + budget.id + ":" + pool.id, () => h("div"));
  cell.className = "b-reading" + (hot ? " b-hot" : "");
  const bar = renderMini(h, { used: bp.used, share: bp.share, line: bp.own.line != null && bp.own.share ? bp.share * bp.own.line / bp.own.share : null, forecast: expanded ? bp.forecast : null });
  bar.style.inlineSize = (pool.inside?.part ?? 100) + "%";
  bar.setAttribute("role", "img");
  const total = bp.used === bp.own.used && bp.share === bp.own.share ? "" : pct(used) + " of " + pct(share) + unit + ", own ";
  const summary = fullName(pool) + ": " + total + spokenSlice(slice, mode, total ? "" : unit);
  bar.setAttribute("aria-label", summary);
  bar.title = summary;
  patchWhenChanged(cell, JSON.stringify([label, bp, summary, outlook, expanded, pool["began-at"], pool.inside, column.pools.length]), () => [
    h("div", { class: "b-figures" },
      label ? h("span", { class: pool.inside ? "b-dim" : "b-small-name" }, label) : null,
      h("strong", null, pct(used)),
      bp.differs || pool.inside || column.pools.some((p) => budget.pools.find((b) => b.pool === p.id)?.share !== bp.share)
        ? h("span", { class: "b-dim" }, "of ", pct(share), pool.inside && pool.inside.part == null ? " of its own limit" : "") : null,
      expanded ? h("span", { class: "b-end b-dim" }, outlook) : null),
    bar,
    pool["began-at"] ? renderSliceStatus(ctx, expanded ? slice : { ...slice, lent: 0 }) : null,

  ]);
  return cell;
}

export function renderRows(ctx, { baseDivision, displayDivision, columns }) {
  const { doc, h, root, reuseNode, state, getEnforcementMode, mutationsDisabled, startTypingShare, setDraftEntry, saveDraft, clearDraft, closeEditForm, render } = ctx;
  const pools = displayDivision.pools ?? [];

  const cols = columns.length + 2;
  const mode = getEnforcementMode();
  const countCls = mode === "unknown" ? "b-count b-muted" : "b-count";
  const heldCount = (id) => mode === "not-applied" ? 0 : baseDivision.budgets.find((b) => b.id === id)?.held ?? 0;
  const out = [];

  const emitRow = ({ id, name, target = null, sub = false, dim = false, shareValue = null, twist = false, count = 0, title = null, renderCell, detailNode = null }) => {
    const key = target ? targetKey(target) : null;
    const typing = key && state.draft?.typing?.at === "row" && state.draft.typing.key === key ? state.draft.typing : null;
    const open = state.rows.has(id);
    const budget = displayDivision.budgets.find((b) => b.id === id);
    const readings = (column) => {
      const lanes = reuseNode("cell-group:" + id + ":" + column.id, () => h("div", { class: "b-lanes" }));
      patchChildren(lanes, column.groups.map((group) => {
        const block = reuseNode("cell-block:" + id + ":" + group[0].id, () => h("div"));
        const visible = group.filter((p) => open || column.open || insideFirst(p, displayDivision, budget));
        patchChildren(block, visible.map((p) => renderCell(p, column, open)));
        return block;
      }));
      return lanes;
    };
    const pressRow = (event) => {
      if (twist && !event.target.closest("button,input,select,form,.b-detail,.d-says")) ctx.toggleRow(id);
    };

    const labelNode = twist
      ? reuseButton(doc, h, reuseNode, `twist-${id}`, {
          className: "b-name b-twist",
          ariaExpanded: String(open),
          iconName: open ? "chevron-down" : "chevron-right",
          text: name,
          onclick: () => ctx.toggleRow(id),
        })
      : reuseNode(`row-plain:${id}`, () => h("span", { class: "b-plain" }), (el) => {
          if (el.textContent !== name) el.textContent = name;
          if (title) {
            if (el.getAttribute("title") !== title) el.setAttribute("title", title);
          } else if (el.hasAttribute("title")) {
            el.removeAttribute("title");
          }
        });

    const shareNode =
      shareValue === null
        ? null
        : state.loading
          ? h("i", { class: "b-skel", style: "inline-size:36px" })
          : target
            ? renderShareControl({
                doc,
                h,
                root,
                reuseNode,
                focusId: `row-share-${key}`,
                name,
                value: shareValue,
                text: state.draft?.typing?.key === key && state.draft.typing.text !== undefined ? state.draft.typing.text : state.draft?.entries.get(key)?.text,
                typing: Boolean(typing && typing.poolId === null),
                disabled: mutationsDisabled() || !!(state.selectedPoolId || state.addForm || state.editForm),
                bad: Boolean(state.draft?.parseErrors.has(key) || (state.draft?.refusal?.limit?.target && targetKey(state.draft.refusal.limit.target) === key)),
                onType: () => startTypingShare(target, "row", null),
                onText: (t) => setDraftEntry(target, t, null),
                onSave: () => void saveDraft(),
                onCancel: clearDraft,
              })
            : reuseNode(`row-share-still:${id}`, () => h("span", { class: "d-num d-still" }), (el) => {
                const t = pct(shareValue);
                if (el.textContent !== t) el.textContent = t;
              });

    const countTag =
      count > 0
        ? reuseNode(`row-count:${id}`, () => h("span"), (el) => {
            if (el.className !== countCls) el.className = countCls;
            const text = `${count} held`;
            if (el.textContent !== text) el.textContent = text;
          })
        : null;

    const saysNode = typing
      ? renderSays(ctx, {
          baseDivision,
          target,
          hint: typing.poolId
            ? `${poolNameById(baseDivision, typing.poolId)} only. Elsewhere ${
                target.kind === "reserve"
                  ? pct(baseDivision.reserve.share)
                  : pct(baseDivision.budgets.find((b) => b.id === target.budget)?.share ?? 0)
              }`
            : null,
        })
      : null;

    const cls = `${sub ? "b-sub-row" : ""}${dim ? " b-dim" : ""}`.trim();

    if (state.narrow) {
      const topEl = reuseNode(`c-top:${id}`, () => h("div", { class: "c-top" }));
      const endEl = reuseNode(`c-end:${id}`, () => h("span", { class: "b-end" }));
      patchChildren(endEl, [shareNode]);
      patchChildren(topEl, [labelNode, countTag, endEl]);

      const usesEl = reuseNode(`c-uses:${id}`, () => h("div", { class: "c-uses" }));
      const useChildren = [];
      for (const column of columns) {
        if (!column.pools.length) continue;
        const useRow = reuseNode("c-use:" + id + ":" + column.id, () => h("div", { class: "c-use" }));
        const label = reuseNode("phone-label:" + id + ":" + column.id, () => h("span", { class: "b-provider-label" }));
        patchWhenChanged(label, column.name, () => [createProviderMark(doc, column.id, 14), doc.createTextNode(column.name)]);
        patchChildren(useRow, [label, readings(column)]);
        useChildren.push(useRow);
      }
      patchChildren(usesEl, useChildren);

      const li = reuseNode(
        `narrow-row:${id}`,
        () => h("li", { id: `row-${id}` }),
        (el) => {
          el.className = `c-row ${cls}`.trim();
        },
      );
      li.onclick = pressRow;
      patchChildren(li, [topEl, typing && !typing.poolId ? saysNode : null, usesEl, detailNode]);
      out.push(li);
    } else {
      const thEl = reuseNode(
        `row-th:${id}`,
        () => h("th", { scope: "row" }),
        (el) => {
          if (cls) el.className = cls;
          else el.removeAttribute("class");
        },
      );
      patchChildren(thEl, [labelNode, countTag]);

      const shareTd = reuseNode(`row-share-td:${id}`, () => h("td", { class: "b-share-cell" }));
      patchChildren(shareTd, [shareNode]);

      const poolTds = columns.map((pool) => {
        const td = reuseNode(`row-pool-td:${id}:${pool.id}`, () => h("td"));
        patchChildren(td, [readings(pool)]);
        return td;
      });

      const tr = reuseNode(
        `row:${id}`,
        () => h("tr", { id: `row-${id}` }),
        (el) => {
          if (open || typing) el.className = "b-opened";
          else el.removeAttribute("class");
        },
      );
      tr.onclick = pressRow;
      patchChildren(tr, [thEl, shareTd, ...poolTds]);
      out.push(tr);

      if (saysNode) {
        const saysTd = reuseNode(
          `row-under-says-td:${id}`,
          () => h("td"),
          (el) => el.setAttribute("colspan", String(cols)),
        );
        patchChildren(saysTd, [saysNode]);
        const saysTr = reuseNode(`row-under-says:${id}`, () => h("tr", { class: "b-under" }));
        patchChildren(saysTr, [saysTd]);
        out.push(saysTr);
      }
      if (detailNode) {
        const detTd = reuseNode(
          `row-under-detail-td:${id}`,
          () => h("td"),
          (el) => el.setAttribute("colspan", String(cols)),
        );
        patchChildren(detTd, [detailNode]);
        const detTr = reuseNode(`row-under-detail:${id}`, () => h("tr", { class: "b-under" }));
        patchChildren(detTr, [detTd]);
        out.push(detTr);
      }
    }
  };

  const { budgets, reserve } = displayDivision;
  const ordered = budgets.filter((b) => !b.product && b.id !== "unassigned")
    .flatMap((b) => [b, ...budgets.filter((epic) => epic.product === b.id)]);
  for (const budget of [...ordered, ...budgets.filter((b) => b.id === "unassigned")]) {
    const { id, name, share } = budget;
    const fresh = !baseDivision.budgets.some((b) => b.id === id);
    emitRow({
      id, name, shareValue: share, sub: !!budget.product, twist: !fresh,
      target: id === "unassigned" || fresh ? null : { kind: "budget", budget: id },
      count: heldCount(id),
      renderCell: (pool, column, open) => renderBudgetCell(ctx, budget, pool, column, open),
      detailNode: state.rows.has(id) && baseDivision["revision"] != null && state.overview["limits-set"] ? renderDetail(ctx, budget, displayDivision) : null,
    });
  }
  const quiet = (id, pool, column, text) => patchWhenChanged(reuseNode("quiet:" + id + ":" + pool.id, () => h("div")), JSON.stringify([text, pool.name, column.groups.length]), () => [h("div", { class: "b-figures b-dim" },
    pool.inside || column.groups.length > 1 ? h("span", { class: pool.inside ? "" : "b-small-name" }, pool.name) : null, text)]);
  emitRow({
    id: "reserve", name: "Reserve", target: { kind: "reserve" }, shareValue: reserve.share, dim: true,
    renderCell: (pool, column) => {
      const rp = reserve.pools.find((x) => x.pool === pool.id);
      if (!rp) return null;
      return quiet("reserve", pool, column, rp.left == null ? "–" : pct(partOfWeek(pool, rp.left)) + " left" + (rp.differs ? " of " + pct(partOfWeek(pool, rp.share)) : ""));
    },
  });
  emitRow({
    id: "outside", name: "Used elsewhere", dim: true,
    renderCell: (pool, column) => quiet("outside", pool, column, [
      pool.outside === null ? "Not known yet" : pct(partOfWeek(pool, pool.outside)),
      pool["before-measuring"] > 0 ? "Before measuring " + pct(partOfWeek(pool, pool["before-measuring"])) : null,
      pool["not-divided"] > 0 ? "Not divided yet " + pct(partOfWeek(pool, pool["not-divided"])) : null,
    ].filter(Boolean).join(" · ")),
  });

  return out;
}
