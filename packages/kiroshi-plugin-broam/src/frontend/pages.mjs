// Kiroshi owns the URL. The empty path comes from the sidebar. An explicit
// path (including Back and Forward) always wins over the notification count.
import { callBroam } from "./api.mjs";
import { controlIdentityKey, patchChildren, patchWhenChanged, renderCopyCommand, reuseButton } from "./dom.mjs";
import { coveredByEpic } from "./format.mjs";
import { renderEnvironments } from "./environments.mjs";
import { renderPeople } from "./lists.mjs";
import { renderFinishButton } from "./finished.mjs";

export const PAGES = { budgets: "Budgets", notifications: "Notifications", environments: "Environments", reporting: "Reporting" };

export function renderNavigation({ h, doc, reuseNode, state, navigate }) {
  const nav = reuseNode("navigation", () => h("nav", { class: "b-tabs", "aria-label": "Broam" }));
  patchChildren(nav, Object.entries(PAGES).map(([path, name]) =>
    reuseButton(doc, h, reuseNode, "tab-" + path, {
      className: "",
      onclick: () => navigate(path),
      update(button) {
        if (path === state.page) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
        const count = path === "notifications" && state.notificationCount;
        patchWhenChanged(button, String(count), () => [doc.createTextNode(name), count && h("span", { class: "b-badge" }, count)]);
      },
    })));
  return nav;
}

// Only publish a complete read. An interrupted second part must not clear
// the other choices from an edit or turn a partial row into an empty one.
export async function readParts(host, action, payload, options) {
  const answer = await callBroam(host, action, payload, options);
  if (!answer.ok || !answer.result.next) return answer;
  const result = structuredClone(answer.result);
  const seen = new Set();
  while (result.next) {
    if (seen.has(result.next)) return { ok: false, kind: "refused", refused: { message: "The list did not finish. Try again." } };
    seen.add(result.next);
    const part = await callBroam(host, action, { ...payload, after: result.next }, options);
    if (!part.ok) return part;
    if (part.result.caller !== result.caller || part.result.revision !== result.revision) {
      return { ok: false, kind: "refused", refused: { message: "The list changed. Try again." } };
    }
    for (const [key, items] of Object.entries(part.result)) {
      if (Array.isArray(items)) result[key].push(...items);
    }
    result.next = part.result.next;
  }
  return { ...answer, result };
}

// The form's starting values come from choices. The closed rows have no covers.
export function withChoices(page, { choices, rows }) {
  if (!choices) return page;
  const finished = [...rows.values()].flatMap((row) => row.data?.finished ?? []);
  const data = { ...page, finished, workspaces: choices.environments, "thread-groups": choices["thread-groups"],
    "work-types": choices["work-types"], planned: choices.epics, workflows: choices.workflows };
  const budgets = page.division.budgets.map((budget) => ({ ...budget, covers: coveredByEpic(data, budget.id) }));
  return { ...data, division: { ...page.division, budgets } };
}

// Keep the existing environment controls and By person table while the other
// three views move to their own renderers.
export function pageData(path, result) {
  if (path === "budgets") return result;
  const division = { revision: result.revision, budgets: [], pools: [] };
  if (path === "reporting") {
    const people = new Map();
    for (const { pool, weeks } of result.pools) {
      division.pools.push(pool);
      for (const row of weeks[0]?.rows ?? []) {
        const key = JSON.stringify([row.kind, row.id]);
        if (!people.has(key)) people.set(key, { operator: row.name, used: [] });
        people.get(key).used.push({ pool: pool.id, used: row.used });
      }
    }
    return { ...result, division, operators: [...people.values()] };
  }
  if (path === "environments") {
    const ids = new Set([...result.unjoined, ...result.environments.map((ws) => ({ used: ws["without-thread"] }))]
      .flatMap((entry) => entry.used.map(({ pool }) => pool)));
    division.pools = [...ids].map((id) => ({ id, provider: id.split("/")[0] }));
    return { ...result, division, workspaces: result.environments };
  }
  return { ...result, division };
}

export function renderOtherPage(ctx) {
  const { h, doc, reuseNode, state, navigate, copyCommand } = ctx;
  const page = state.overview;
  if (state.page === "environments") {
    return [page.environments.length ? renderEnvironments(ctx) : null, renderCopyCommand(doc, h, { text: page["join-command"], copyId: "join", copied: state.copiedKey === "join", onCopy: copyCommand, reuseNode })];
  }
  if (state.page === "reporting") return renderPeople(ctx);
  if (!page.notifications.length) return h("p", { class: "b-empty" }, "Nothing needs you");
  return page.notifications.map((entry) => {
    const { epic, reset, environment } = entry;
    const actions = [];
    if (entry.limit) {
      const payload = { revision: page.revision, "work-type": entry.limit["work-type"] };
      const name = entry.limit.name;
      actions.push(reuseButton(doc, h, reuseNode, controlIdentityKey("end-limit", payload), {
        text: "End limit",
        disabled: ctx.mutationsDisabled(),
        onclick: () => ctx.runAction({ key: entry.id, action: "limit.end", payload, summary: name + ": limit ended" }),
      }));
    }
    if (entry["join-command"]) actions.push(renderCopyCommand(doc, h, { text: entry["join-command"], copyId: entry.id, copied: state.copiedKey === entry.id, onCopy: copyCommand, reuseNode }));
    if (epic) actions.push(renderFinishButton(ctx, { epic: epic.owner, name: epic.name }));
    if (reset || environment || epic) actions.push(reuseButton(doc, h, reuseNode, "go-" + entry.id, {
      text: reset ? "Open " + reset.provider.name : epic ? "Add budget" : "Show",
      onclick: () => {
        if (epic) state.plan = epic;
        navigate(environment ? "environments" : "budgets", reset ? { open: reset.provider.id } : environment ? { environment: environment.id } : {});
      },
    }));
    const row = reuseNode("notice-" + entry.id, () => h("div", { class: "b-alert" }));
    patchChildren(row, [h("span", { class: "b-grow" }, entry.text), ...actions]);
    return row;
  });
}
