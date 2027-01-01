// The Environments page: a line for each environment, with its problem and whether it is held to budgets. An open line
// has its agents, its addresses and the way to disconnect it. Keys that nobody has joined with and the command that
// joins an environment stand below.
import { controlIdentityKey, createIcon, createProviderMark, patchChildren, patchWhenChanged, renderCopyCommand, renderSection, reuseButton } from "./dom.mjs";
import { andList, formatWhen, pct } from "./format.mjs";
import { renderRepair, unaskedWords } from "./notifications.mjs";

const DAY_MS = 86_400_000;

/** A single turn that an agent let go says nothing about the next one. `notifications` has an entry from the second on. */
const isLoose = (agent) => agent["turns-without-asking"] > 1;

/** What is wrong with an environment, in words. It is amber when Notifications has it too. */
function problemOf(ws, now) {
  const since = ws["unreachable-since"];
  if (since) return { icon: "wifi-off", text: `Not reached since ${formatWhen(since, now)}`, isHot: Date.parse(now) - Date.parse(since) >= DAY_MS };
  const loose = ws.held ? ws["coding-agents"].filter(isLoose) : [];
  return loose.length ? { icon: "triangle-alert", text: `${andList(loose.map(({ name }) => name))} ${loose.length > 1 ? "aren’t" : "isn’t"} held`, isHot: true } : null;
}

function renderAgent(ctx, ws, agent) {
  const { doc, h, reuseNode, state } = ctx;
  const { at: now, "join-command": command, "unread-providers": unread } = state.overview;
  const key = `${ws.id}:${agent["provider-instance"]}`;
  const row = reuseNode(`env-agent:${key}`, () => {
    const [name, words] = [h("span"), h("span")];
    const dd = h("dd");
    const el = h("div", null, h("dt", null, createProviderMark(doc, agent.provider, 16), name), dd);
    el._els = { name, words, dd };
    return el;
  });
  const { name, words, dd } = row._els;
  if (name.textContent !== agent.name) name.textContent = agent.name;
  const isSilent = ws.held && agent.state === "not-asking";
  const needsRepair = isSilent && isLoose(agent) && !ws["unreachable-since"];
  const asked = agent["last-asked-at"];
  const text = isSilent ? unaskedWords(agent, now)
    : ws.held && unread.some(({ provider }) => provider.id === agent.provider) ? "Not held until its provider is read"
    : asked ? `Last asked ${formatWhen(asked, now)}` : "Has not asked yet";
  if (words.textContent !== text) words.textContent = text;
  words.className = needsRepair ? "b-warning" : "b-dim";
  if (!needsRepair) state.repairs?.delete(key);
  const repair = needsRepair ? renderRepair(ctx, { environment: ws, agent, command }) : null;
  patchChildren(dd, [words, repair?.button, repair?.note]);
  return row;
}

function usedWords(used, pools) {
  return used.filter((one) => one.used > 0).map(({ pool, used: share }) => `${pools.find(({ id }) => id === pool)?.name ?? pool} ${pct(share)}`).join(", ");
}

/** What an open line has besides the agents: each a name and a value that can be selected. */
function placesOf(ws, pools) {
  const keys = ws["client-ids"];
  const outside = usedWords(ws["without-thread"], pools);
  return [
    ["T3 Code", ws.address],
    keys.length ? [keys.length > 1 ? "Xolotl keys" : "Xolotl key", keys.join(", ")] : null,
    outside ? ["Used outside threads", outside] : null,
  ].filter(Boolean);
}

/** Asks once in place, because what an environment uses afterwards is held by nobody. */
function renderLeave(ctx, ws) {
  const { doc, h, reuseNode, state, render, setPendingFocus, mutationsDisabled, hasOpenPress, revisionForPress } = ctx;
  const box = reuseNode(`env-leave:${ws.id}`, () => {
    const el = h("div", { class: "e-leave" });
    el.addEventListener("keydown", (event) => event.key === "Escape" && el._onEscape?.());
    return el;
  });
  const keep = () => {
    state.leaving = null;
    setPendingFocus(`ws-leave:${ws.id}`);
    render();
  };
  box._onEscape = state.leaving === ws.id ? keep : null;
  if (state.leaving !== ws.id) {
    patchChildren(box, [reuseButton(doc, h, reuseNode, `ws-leave:${ws.id}`, {
      className: "b-btn b-ghost",
      attrs: { "data-action": "ws-leave", "data-workspace-id": ws.id },
      ariaLabel: `Disconnect ${ws.name}`,
      iconName: "unlink",
      text: "Disconnect",
      disabled: mutationsDisabled(),
      onclick: () => {
        state.leaving = ws.id;
        setPendingFocus(`ws-keep:${ws.id}`);
        render();
      },
    })]);
    return box;
  }
  const count = ws["coding-agents"].length;
  const question = reuseNode(`env-leave-q:${ws.id}`, () => h("span"));
  const text = `Disconnect ${ws.name}? ${count === 1 ? "Its agent is" : count ? `Its ${count} agents are` : "It is"} not held any more, and what ${count === 1 ? "it uses" : count ? "they use" : "it uses"} counts in Unassigned.`;
  if (question.textContent !== text) question.textContent = text;
  const payload = { revision: revisionForPress(), workspace: ws.id };
  patchChildren(box, [
    question,
    reuseButton(doc, h, reuseNode, controlIdentityKey("ws-rm", payload), {
      className: "b-btn b-danger",
      attrs: { "data-action": "ws-rm", "data-workspace-id": ws.id },
      text: "Disconnect",
      disabled: mutationsDisabled() || hasOpenPress(`ws-rm-${ws.id}`),
      onclick: () => changeEnvironment(ctx, ws, { scope: "ws-rm", action: "workspace.remove", payload, label: `${ws.name} disconnected`, onOk: () => { state.leaving = null; } }),
    }),
    reuseButton(doc, h, reuseNode, `ws-keep:${ws.id}`, { attrs: { "data-action": "ws-keep" }, text: "Keep", onclick: keep }),
  ]);
  return box;
}

function changeEnvironment(ctx, ws, { scope, action, payload, label, ...rest }) {
  const { state, startPress } = ctx;
  const say = (message) => {
    state.envError = { workspaceId: ws.id, message };
  };
  state.envError = null;
  void startPress({ scopeKey: `${scope}-${ws.id}`, action, payload, label, summary: label, ...rest, onRefused: (refused) => say(refused.message), onLocalError: say });
}

function renderEnvironment(ctx, ws) {
  const { doc, h, reuseNode, state, render, getEnforcementMode, mutationsDisabled, hasOpenPress, revisionForPress } = ctx;
  const { at: now, pools } = state.overview;
  const isOpen = state.openEnvironments.has(ws.id);
  const toggle = () => {
    if (isOpen) state.openEnvironments.delete(ws.id);
    else state.openEnvironments.add(ws.id);
    if (state.leaving === ws.id) state.leaving = null;
    render();
  };
  const name = reuseButton(doc, h, reuseNode, `env-open:${ws.id}`, {
    className: "e-name",
    attrs: { "data-action": "ws-open", "data-workspace-id": ws.id },
    ariaExpanded: String(isOpen),
    ariaControls: isOpen ? `env-more-${ws.id}` : null,
    iconName: isOpen ? "chevron-down" : "chevron-right",
    text: ws.name,
    onclick: toggle,
  });
  const problem = problemOf(ws, now);
  const problemEl = reuseNode(`env-problem:${ws.id}`, () => h("span", { class: "e-problem" }));
  // Nobody knows whether that is still so while Broam does not answer.
  const isHot = problem?.isHot && getEnforcementMode() !== "unknown";
  patchWhenChanged(problemEl, JSON.stringify([problem, isHot]), () => (problem ? [h("span", { class: `b-note ${isHot ? "b-warning" : "b-dim"}` }, createIcon(doc, problem.icon), h("span", null, problem.text))] : []));
  const agents = ws["coding-agents"];
  const marks = reuseNode(`env-marks:${ws.id}`, () => h("span", { class: "e-marks" }));
  patchWhenChanged(marks, JSON.stringify(agents.map(({ name: of, provider }) => [of, provider])), () => agents.map((agent) => h("span", { role: "img", "aria-label": agent.name, title: agent.name }, createProviderMark(doc, agent.provider, 16))));

  const payload = { revision: revisionForPress(), workspace: ws.id, held: !ws.held };
  const hold = reuseButton(doc, h, reuseNode, controlIdentityKey("ws-hold", payload), {
    className: "b-switch",
    focusId: `ws-hold:${ws.id}`,
    role: "switch",
    attrs: { "data-action": "ws-hold", "data-workspace-id": ws.id },
    ariaLabel: `Hold ${ws.name} to budgets`,
    ariaChecked: String(ws.held),
    disabled: mutationsDisabled() || hasOpenPress(`ws-hold-${ws.id}`),
    createChildren: () => h("i"),
    onclick: () => changeEnvironment(ctx, ws, { scope: "ws-hold", action: "workspace.hold", payload, label: `${ws.name}: ${ws.held ? "measured only" : "held to budgets"}`, okFocus: () => [`ws-hold:${ws.id}`], staysPut: true }),
  });
  const line = reuseNode(`env-line:${ws.id}`, () => {
    const el = h("div", { class: "e-line" });
    el.addEventListener("click", (event) => {
      if (!event.target.closest("button")) el._onPress();
    });
    return el;
  });
  line._onPress = toggle;
  patchChildren(line, [name, problemEl, marks, hold]);

  const error = state.envError?.workspaceId === ws.id
    ? reuseNode(`env-error:${ws.id}`, () => h("p", { class: "b-error e-error", role: "alert" }), (el) => {
        if (el.textContent !== state.envError.message) el.textContent = state.envError.message;
      })
    : null;
  let more = null;
  if (isOpen) {
    more = reuseNode(`env-more:${ws.id}`, () => h("div", { class: "e-more", id: `env-more-${ws.id}` }));
    const agentsEl = agents.length ? reuseNode(`env-agents:${ws.id}`, () => h("dl")) : null;
    if (agentsEl) patchChildren(agentsEl, agents.map((agent) => renderAgent(ctx, ws, agent)));
    const facts = placesOf(ws, pools);
    const factsEl = reuseNode(`env-facts:${ws.id}`, () => h("dl"));
    patchWhenChanged(factsEl, JSON.stringify(facts), () => facts.map(([what, value]) => h("div", null, h("dt", null, what), h("dd", null, h("span", { class: "e-value" }, value)))));
    patchChildren(more, [agentsEl, factsEl, renderLeave(ctx, ws)]);
  }
  const item = reuseNode(`env-row:${ws.id}`, () => h("li", { class: "e-item", id: `env-${ws.id}` }));
  patchChildren(item, [line, error, more]);
  return item;
}

export function renderEnvironments(ctx) {
  const { doc, h, reuseNode, state, copyCommand } = ctx;
  const { workspaces, unjoined, pools, "join-command": command } = state.overview;
  const join = renderSection(h, {
    id: "join",
    title: "Join an environment",
    reuseNode,
    children: renderCopyCommand(doc, h, { text: command, copyId: "join", copied: state.copiedKey === "join", onCopy: copyCommand, reuseNode }),
  });
  let list = null;
  if (workspaces.length) {
    list = reuseNode("environments", () => h("section", { id: "environments", class: "e-list", "aria-label": "Environments" }, h("div", { class: "e-top", "aria-hidden": "true" }, "Held to budgets"), h("ul")));
    patchChildren(list.lastChild, workspaces.map((ws) => renderEnvironment(ctx, ws)));
  }
  let keys = null;
  if (unjoined.length) {
    const rows = reuseNode("env-unjoined", () => h("ul", { class: "b-list e-keys" }));
    patchWhenChanged(rows, JSON.stringify([unjoined, pools]), () => unjoined.map((one) => h("li", null, h("b", null, one["client-id"]), h("span", { class: "b-dim" }, usedWords(one.used, pools) || "Nothing used"))));
    keys = renderSection(h, { id: "keys", title: "Xolotl keys without an environment", reuseNode, children: rows });
  }
  return [list, keys, join];
}

/** Opens the line that an address names, once, and puts the focus there. */
export function openEnvironment(state, id) {
  state.openEnvironments.add(id);
  return `env-open:${id}`;
}
