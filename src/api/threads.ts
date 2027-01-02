import type {
  After,
  Attribution,
  Caller,
  ThreadFilter,
  ThreadId,
  ThreadList,
  ThreadPage,
  ThreadRow,
  Warning,
  WorkspaceId,
} from "../interface/http-api.generated.ts";
import { attributions, type Attributions } from "../labels/attribution.ts";
import { DAY, type Seconds } from "../pools/types.ts";
import type { Store } from "../store/store.ts";
import { inParts, list } from "./parts.ts";
import { time, timeOrNull } from "./words.ts";

const cents = (usd: number): number => Math.round(usd * 100) / 100;

/** Builds the 0.3 `Attribution` view for a single thread. */
export function attributionView(
  _store: Pick<Store, "books">,
  by: Attributions,
  workspace: WorkspaceId,
  thread: ThreadId,
  extraWarnings: readonly Warning[] = [],
): Attribution {
  return by.explained(workspace, thread, extraWarnings);
}

export interface ThreadQueryOptions {
  readonly store: Store;
  readonly filter: ThreadFilter;
  readonly heldKeys: ReadonlySet<string>;
  readonly now: Seconds;
}

/** Builds filtered, sorted `ThreadRow[]` across all joined workspaces. */
export function threadRows({ store, filter, heldKeys, now }: ThreadQueryOptions): ThreadRow[] {
  const by = attributions(store);
  const workspacesById = new Map(store.workspaces().map((w) => [w.id, w.name]));
  const projectsByKey = new Map(store.projects().map((p) => [`${p.workspace}\n${p.id}`, p]));
  const groupsById = new Map(store.threadGroups().map((g) => [g.id, g.name]));
  const from = filter.from === undefined ? now - 90 * DAY : Math.floor(Date.parse(filter.from) / 1000);
  const to = filter.to === undefined ? now + 1 : Math.floor(Date.parse(filter.to) / 1000);

  const sessionToThread = new Map<string, string>();
  for (const s of store.threadSessions()) sessionToThread.set(`${s.workspace}\n${s.session}`, `${s.workspace}\n${s.thread}`);

  const spentByThread = new Map<string, { usd: number; last: Seconds }>();
  for (const w of store.books.worked(from)) {
    if (w.workspace === null || w.session === null) continue;
    if (w.latest >= to) continue;
    const key = sessionToThread.get(`${w.workspace}\n${w.session}`);
    if (key === undefined) continue;
    const cur = spentByThread.get(key) ?? { usd: 0, last: 0 };
    cur.usd += w.usd;
    cur.last = Math.max(cur.last, w.latest);
    spentByThread.set(key, cur);
  }

  const explicitSet = filter.threads === undefined ? null : new Set(filter.threads.map(({ workspace, thread }) => `${workspace}\n${thread}`));
  const search = filter.search?.toLowerCase();

  const rows: (ThreadRow & { readonly _sort: Seconds })[] = [];
  for (const t of store.threads()) {
    const key = `${t.workspace}\n${t.id}`;
    if (explicitSet !== null && !explicitSet.has(key)) continue;
    if (filter.workspace !== undefined && t.workspace !== filter.workspace) continue;
    if (search !== undefined && !(t.title ?? "").toLowerCase().includes(search)) continue;
    if (filter["thread-group"] !== undefined && t.group !== filter["thread-group"]) continue;
    const proj = projectsByKey.get(`${t.workspace}\n${t.project}`);
    if (filter.project !== undefined && t.project !== filter.project && proj?.name !== filter.project) continue;
    const repo = by.repo(t.workspace, t.id);
    if (filter.repo !== undefined && repo !== filter.repo.toLowerCase()) continue;
    const resolved = by.of(t.workspace, t.id);
    if (filter.budget !== undefined && resolved.budget.id !== filter.budget && resolved.slice?.id !== filter.budget) continue;
    const isHeld = heldKeys.has(key);
    if (filter.held !== undefined && isHeld !== filter.held) continue;
    const facts = store.books.factsOf({ workspace: t.workspace, thread: t.id });
    if (filter.scheduled !== undefined && facts.isScheduled !== filter.scheduled) continue;
    const usage = spentByThread.get(key);
    if ((filter.from !== undefined || filter.to !== undefined) && usage === undefined) continue;

    rows.push({
      thread: { workspace: t.workspace, thread: t.id },
      title: t.title,
      "workspace-name": workspacesById.get(t.workspace) ?? t.workspace,
      "thread-group": t.group === null ? null : { id: t.group, name: groupsById.get(t.group) ?? t.group },
      project: { id: t.project, name: proj?.name ?? t.project },
      repo,
      model: t.model == null ? null : { "provider-instance": t.model.instance, model: t.model.model },
      budget: { id: resolved.budget.id, name: resolved.budget.name },
      "sub-slice": resolved.slice === null ? null : { id: resolved.slice.id, name: resolved.slice.name },
      by: resolved.by,
      "work-type": by.workType(t.workspace, t.id).value,
      operator: by.explained(t.workspace, t.id).operator.value,
      scheduled: facts.isScheduled,
      parent: t.parent === null ? null : { workspace: t.workspace, thread: t.parent },
      held: isHeld,
      "spent-usd": cents(usage?.usd ?? 0),
      "last-used-at": timeOrNull(usage?.last ?? null),
      _sort: usage?.last ?? 0,
    });
  }

  rows.sort((a, b) => b._sort - a._sort || (a.thread.thread < b.thread.thread ? -1 : 1));
  return rows.map(({ _sort: _, ...row }) => row);
}

/** Automation `GET /v1/threads` response with cursor pagination and `limit`. */
export function threadPage(options: ThreadQueryOptions & { readonly limit: number; readonly after?: After }): ThreadPage {
  const all = threadRows(options);
  const start = options.after === undefined ? 0 : Math.max(0, Number.parseInt(Buffer.from(options.after, "base64url").toString(), 10) || 0);
  const slice = all.slice(start, start + options.limit);
  const next = start + options.limit < all.length ? Buffer.from(String(start + options.limit)).toString("base64url") : null;
  return { at: time(options.now), threads: slice, next };
}

/** People `threads` action response with Kiroshi 200 KiB chunking. */
export function threadList(options: ThreadQueryOptions & { readonly caller: Caller; readonly after?: After }): ThreadList {
  const all = threadRows(options);
  const beside = { at: time(options.now), caller: options.caller };
  return { ...beside, ...inParts({ threads: list(all, ({ thread: { workspace, thread } }) => `${workspace}\n${thread}`) }, options.after, beside) };
}
