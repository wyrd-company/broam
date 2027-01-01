// Project one mutable installation into the separate reads and change results.
// The backend stand-in validates the resulting wire objects, including all pages.
function divisionView({ caps, pools, budgets, ...rest }, held = []) {
  return {
    ...rest,
    pools: pools.map((p) => ({ inside: null, "plan-until": p["resets-at"], "expected-reset": null, ...p })),
    budgets: budgets.map(({ covers, ...b }) => ({ "never-borrows": false, held: held.filter((t) => t.budget === b.id).length, ...b })),
  };
}

export function pageFixture(data, action, payload = {}) {
  const { at, caller, division, "xolotl-silent-since": silent } = data;
  const common = { at, caller, "xolotl-silent-since": silent };
  const held = data["held-threads"];
  const pools = division.pools.map(({ id, provider, name, "full-name": full }) => ({ id, provider, name, "full-name": full }));
  const ref = (id) => {
    const b = division.budgets.find((one) => one.id === id);
    return { id, name: b?.name ?? id };
  };
  if (action === "notifications") return { ...common, revision: division.revision, pools, notifications: data.notifications ?? data.planned.map((epic) => ({ id: "epic-planned:" + epic.owner, kind: "epic-planned", since: at, text: epic.name + " is planned and has no budget", epic })), more: 0 };
  if (action === "budget") {
    const id = payload.budget;
    const covers = [];
    for (const ws of data.workspaces) {
      if (ws["covered-by"] === id) covers.push({ source: { kind: "workspace", workspace: ws.id }, name: ws.name, environment: null, used: [] });
      for (const p of ws.projects) {
        if ((p["covered-by"] ?? ws["covered-by"] ?? "unassigned") === id || !data["limits-set"]) {
          covers.push({ source: { kind: "project", workspace: ws.id, project: p.id }, name: p.name, environment: ws.name, used: p.used });
        }
      }
    }
    for (const g of data["thread-groups"]) {
      if (g["covered-by"] === id) covers.push({ source: { kind: "thread-group", "thread-group": g.id }, name: g.name, environment: null, used: [] });
    }
    return { at, budget: ref(id), covers, finished: data.finished.filter((e) => e["counts-in"].id === id),
      "held-threads": held.filter((t) => t.budget === id), "extra-usage": data.overrides.filter((o) => o.budget.id === id), next: null };
  }
  if (action === "choices") {
    return { at, "work-types": data["work-types"].map((t) => ({ "covered-by": null, "last-week": [], ...t })), epics: data.planned,
      "thread-groups": data["thread-groups"], workflows: data.workflows,
      environments: data.workspaces.map(({ id, name, projects, "covered-by": owner }) => ({ id, name, projects, "covered-by": owner })), next: null };
  }
  if (action === "environments") {
    return { ...common, revision: division.revision, "join-command": data["join-command"], pools, unjoined: data.unjoined, "unread-providers": data["unread-providers"],
      environments: data.workspaces.map(({ projects, "covered-by": owner, "coding-agents": agents, ...ws }) =>
        ({ ...ws, "coding-agents": agents.map((a) => ({ ...a, "last-asked-at": null, "last-without-asking-at": a.since })) })), next: null };
  }
  if (action === "report") return { ...common, pools: [], next: null };
  const providers = ["claude", "codex", "antigravity"].map((id) => ({
    id, name: id[0].toUpperCase() + id.slice(1), pools: division.pools.filter((p) => p.provider === id).map((p) => p.id),
    "unread-since": data["unread-providers"].find((one) => one.provider.id === id)?.since ?? null,
    "accounts-left-out": data["accounts-left-out"].find((one) => one.provider.id === id)?.accounts ?? 0,
    resets: data.resets.filter((r) => r.provider.id === id), models: id === "claude" ? data.models : [],
  })).filter((p) => p.pools.length || p["unread-since"]);
  return { ...common, "limits-set": data["limits-set"], "events-stopped": data["events-stopped"], environments: data.workspaces.length,
    division: divisionView(division, held), providers, "ready-revision": data["ready-revision"],
    ready: data.ready.map((entry) => ({ budget: ref(entry.item.owner ?? "unassigned"), needs: null, ...entry })) };
}

export function installationCalls(handle) {
  let data;
  return async (input, options) => {
    const { action, payload } = input;
    if (action === "notifications" && !data) return { result: { refused: { code: "invalid-call", message: "No notifications." } } };
    if (["choices", "budget", "notifications", "report"].includes(action)) return { result: { result: pageFixture(data, action, payload) } };
    const outcome = await handle(action === "environments" ? { ...input, action: "budgets" } : input, options);
    const result = outcome?.result?.result;
    if (!result) return outcome;
    if (action === "budgets" || action === "environments") {
      data = result;
      return { result: { result: pageFixture(data, action) } };
    }
    if (!result.division) return outcome;
    const extra = action.endsWith(".preview") ? { "ends-limits": [] } : {};
    return { result: { result: { ...extra, ...result, division: divisionView(result.division, data?.["held-threads"]) } } };
  };
}
