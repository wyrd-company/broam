// Kiroshi owns the URL. The empty path comes from the sidebar. An explicit
// path (including Back and Forward) always wins over the notification count.
import { callBroam } from "./api.mjs";
import { patchChildren, patchWhenChanged, reuseButton } from "./dom.mjs";
import { coveredByEpic } from "./format.mjs";
import { renderEnvironments } from "./environments.mjs";
import { renderNotifications } from "./notifications.mjs";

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

// The controls of every page find the revision in the division.
export function pageData(path, result) {
  if (path === "budgets") return result;
  const division = { revision: result.revision, budgets: [], pools: [] };
  if (path === "environments") {
    division.pools = result.pools;
    return { ...result, division, workspaces: result.environments };
  }
  return { ...result, division };
}

/** The shape of the lists on Notifications and Environments. */
export function renderListSkeleton(h) {
  return h("div", { "aria-busy": "true", "aria-label": "Loading", role: "status" }, [34, 26, 30].map((width) => h("div", { class: "e-skel" }, h("i", { class: "b-skel", style: `inline-size:${width}%` }))));
}

export function renderOtherPage(ctx) {
  if (ctx.state.page === "environments") return renderEnvironments(ctx);
  return renderNotifications(ctx);
}
