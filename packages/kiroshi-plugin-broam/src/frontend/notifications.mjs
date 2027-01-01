// The Notifications page: a line for each thing that needs a person, with what to do about it. An entry goes with its
// cause, so nothing here dismisses one.
import { controlIdentityKey, createIcon, createProviderMark, patchChildren, patchWhenChanged, reuseButton } from "./dom.mjs";
import { expectedResetRemoved } from "./expected-reset.mjs";
import { renderFinishButton } from "./finished.mjs";
import { andList, formatWhen, fullName, pct } from "./format.mjs";

const turnsOf = (count) => `${count} ${count === 1 ? "turn" : "turns"}`;

/** How many turns an agent let go, such as "6 turns since Thu 07:05 started without asking". */
export const unaskedWords = (agent, now) => `${turnsOf(agent["turns-without-asking"])} since ${formatWhen(agent.since, now)} started without asking`;

/** What the entry is about in figures and times. Its title is the service's own text. */
function factsOf(entry, { at: now, pools }) {
  const nameOf = (id) => {
    const found = pools.find((pool) => pool.id === id);
    return found ? fullName(found) : id;
  };
  if (entry.reset) {
    const { because, count, pool, "expires-at": expires } = entry.reset;
    return [
      because === "runs-out" ? `${nameOf(pool)} is down to its reserve.` : null,
      expires ? `${count > 1 ? `${count} resets expire` : "The reset expires"} ${formatWhen(expires, now)}.` : count > 1 ? `There are ${count} resets.` : null,
    ];
  }
  if (entry.agent) return [`${unaskedWords(entry.agent, now)}.`];
  if (entry["expected-at"]) return [`Expected ${formatWhen(entry["expected-at"], now)}.`, `The week resets ${formatWhen(entry["resets-at"], now)}.`];
  if (entry.limit) return ["Set before the update.", entry.limit.exceptions.length ? `${andList(entry.limit.exceptions.map(({ pool, share }) => `${pct(share)} on ${nameOf(pool)}`))}.` : null];
  if (entry.epic) {
    const needs = (entry.epic.estimate?.pools ?? []).filter((one) => one.needs > 0);
    return [needs.length ? `Estimate ${andList(needs.map(({ pool, needs: share }) => `${pct(share)} of ${nameOf(pool)}`))}.` : null];
  }
  return entry.environment ? [`No answer since ${formatWhen(entry.since, now)}.`] : [];
}

const MARKS = { "environment-away": "wifi-off", "old-limit": "tag", "epic-planned": "target" };

/** Copies the command that repairs an agent. When the browser does not let it, the command shows, to be copied by hand. */
function copyRepair(ctx, key, command) {
  const { win, state, render } = ctx;
  const say = (outcome) => {
    (state.repairs ??= new Map()).set(key, outcome);
    render();
  };
  Promise.resolve(win?.navigator?.clipboard?.writeText(command) ?? Promise.reject(new Error("no clipboard"))).then(() => say("copied"), () => say("failed"));
}

/** The button that copies the command, and what follows it. The same on both pages, so that an entry and its agent say one thing. */
export function renderRepair(ctx, { environment, agent, command }) {
  const { doc, h, reuseNode, state } = ctx;
  const key = `${environment.id}:${agent["provider-instance"]}`;
  const outcome = state.repairs?.get(key);
  const button = reuseButton(doc, h, reuseNode, `repair:${key}`, {
    attrs: { "data-action": "copy-repair" },
    ariaLabel: `Copy repair command for ${agent.name} on ${environment.name}`,
    iconName: outcome === "copied" ? "check" : "copy",
    text: "Copy repair command",
    onclick: () => copyRepair(ctx, key, command),
  });
  const note = reuseNode(`repair-note:${key}`, () => h("span", { class: "n-note", role: "status" }));
  patchWhenChanged(note, JSON.stringify([outcome ?? null, command, environment.name]), () =>
    outcome === "copied"
      ? [`Run it on ${environment.name}. Waiting for the next turn of ${agent.name}.`, agent.provider === "codex" ? " Codex may ask to approve the hook in /hooks." : ""].map((text) => doc.createTextNode(text))
      : outcome === "failed" ? [doc.createTextNode(`Run on ${environment.name}: `), h("code", null, command)] : []);
  return { button, note };
}

function actionsOf(ctx, entry, repair) {
  const { doc, h, reuseNode, state, navigate, mutationsDisabled, hasOpenPress, runAction } = ctx;
  const page = state.overview;
  // Each says to assistive technology what it is about, because several entries can have the same button.
  const go = (text, path, search, iconName = "arrow-right") =>
    reuseButton(doc, h, reuseNode, `go:${entry.id}`, { attrs: { "data-action": "go" }, ariaLabel: `${text}: ${entry.text}`, iconName, text, onclick: () => navigate(path, search) });
  const change = ({ text, iconName, action, payload, summary }) => {
    const isOpen = hasOpenPress(entry.id);
    return reuseButton(doc, h, reuseNode, controlIdentityKey(`note:${action}`, payload), {
      attrs: { "data-action": action },
      ariaLabel: `${text}: ${entry.text}`,
      iconName: isOpen ? "loader-circle" : iconName,
      iconCls: isOpen ? "spin" : "",
      text,
      disabled: mutationsDisabled() || isOpen,
      onclick: () => runAction({ key: entry.id, action, payload, summary, okFocus: () => ["tab-notifications"] }),
    });
  };
  switch (entry.kind) {
    case "reset-due":
      return [go(`Open ${entry.reset.provider.name}`, "budgets", { open: entry.reset.provider.id })];
    case "agent-not-asking":
      return [repair.button];
    case "environment-away":
      return [go("Open environment", "environments", { environment: entry.environment.id })];
    case "reset-missed":
      return [
        go("Set a new time", "budgets", { open: entry.pool.provider, from: entry.id }, "calendar-clock"),
        change({ text: "Remove", iconName: "x", action: "reset.expect", payload: { resets: [{ pool: entry.pool.id, at: null }] }, summary: expectedResetRemoved(entry.pool) }),
      ];
    case "old-limit":
      return [
        go("Add budget", "budgets", { from: entry.id }, "plus"),
        change({ text: "Drop the limit", iconName: "x", action: "limit.end", payload: { revision: page.revision, "work-type": entry.limit["work-type"] }, summary: `${entry.limit.name} is not limited any more` }),
      ];
    case "epic-planned":
      return [go("Add budget", "budgets", { from: entry.id }, "plus"), renderFinishButton(ctx, { epic: entry.epic.owner, name: entry.epic.name })];
    default:
      return [];
  }
}

export function renderNotifications(ctx) {
  const { doc, h, reuseNode, state } = ctx;
  const page = state.overview;
  if (!page.notifications.length && !page.more) return reuseNode("notes-none", () => h("p", { class: "b-empty n-none", role: "status" }, "Nothing needs you."));
  const present = new Set(page.notifications.filter(({ agent }) => agent).map(({ environment, agent }) => `${environment.id}:${agent["provider-instance"]}`));
  for (const key of state.repairs?.keys() ?? []) if (!present.has(key)) state.repairs.delete(key);
  const list = reuseNode("notes", () => h("ul", { class: "n-list", "aria-label": "Notifications" }));
  patchChildren(list, page.notifications.map((entry) => {
    const provider = entry.reset?.provider.id ?? entry.agent?.provider ?? entry.pool?.provider;
    const row = reuseNode(`note:${entry.id}`, () => {
      const mark = h("span", { class: "n-mark" }, provider ? createProviderMark(doc, provider, 18) : createIcon(doc, MARKS[entry.kind] ?? "info"));
      const [title, facts, acts] = [h("b"), h("span", { class: "n-facts" }, h("span")), h("span", { class: "b-acts" })];
      const li = h("li", { id: `note-${entry.id}`, "data-kind": entry.kind }, mark, title, facts, acts);
      li._els = { title, facts, text: facts.firstChild, acts };
      return li;
    });
    const { title, facts, text, acts } = row._els;
    const words = factsOf(entry, page).filter(Boolean).join(" ");
    if (title.textContent !== entry.text) title.textContent = entry.text;
    if (text.textContent !== words) text.textContent = words;
    const repair = entry.agent ? renderRepair(ctx, { environment: entry.environment, agent: entry.agent, command: entry["join-command"] }) : null;
    patchChildren(facts, [text, repair?.note]);
    patchChildren(acts, actionsOf(ctx, entry, repair));
    return row;
  }));
  return [list, page.more ? reuseNode("notes-more", () => h("p", { class: "b-dim" }), (el) => { el.textContent = `${page.more} more`; }) : null];
}
