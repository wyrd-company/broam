import type { History, Labels } from "../labels/labels.ts";
import { between, type ChangesOf } from "../pools/measure.ts";
import type { KnownBy, Purposes, WhoseOf } from "../pools/pools.ts";
import { intervalAt, intervalFrom, type Seconds } from "../pools/types.ts";
import type { KnownSession, RemovedCharge, Store, WorkspaceRemoval } from "../store/store.ts";

const chargeKey = ({ interval, client, session }: { readonly interval: Seconds; readonly client?: string | null; readonly session: string | null }): string => `${interval}\n${client ?? ""}\n${session ?? ""}`;
const activeRemovals = (all: readonly WorkspaceRemoval[], at: Seconds): WorkspaceRemoval[] => all.filter(({ at: removedAt, undoneAt }) => removedAt < at && (undoneAt === null || undoneAt >= at));

function indexRemoved(all: readonly RemovedCharge[], active: readonly WorkspaceRemoval[]): Map<string, RemovedCharge> {
  if (active.length === 0 || all.length === 0) return new Map();
  const allowed = new Set(active.map(({ change }) => change));
  const byKey = new Map<string, RemovedCharge>();
  for (const one of all) if (allowed.has(one.change)) byKey.set(chargeKey(one), one);
  return byKey;
}

function indexSessions(sessions: readonly KnownSession[]): {
  readonly byWorkspace: ReadonlyMap<string, { readonly workspace: string; readonly thread: string }>;
  readonly bySession: ReadonlyMap<string, readonly { readonly workspace: string; readonly thread: string }[]>;
} {
  const byWorkspace = new Map<string, { readonly workspace: string; readonly thread: string }>();
  const bySession = new Map<string, { readonly workspace: string; readonly thread: string }[]>();
  for (const { workspace, session, thread } of sessions) {
    const entry = { workspace, thread };
    byWorkspace.set(`${workspace}/${session}`, entry);
    bySession.getOrInsertComputed(session, () => []).push(entry);
  }
  return { byWorkspace, bySession };
}

function whoseBy(sessions: readonly KnownSession[], byWorkspaceRemovals: ReadonlyMap<string, readonly WorkspaceRemoval[]>, cutoff: Seconds | { readonly beforeNumber: number }): WhoseOf {
  const { byWorkspace, bySession } = indexSessions(sessions);
  const isRemoved = (workspace: string, interval: Seconds): boolean =>
    byWorkspaceRemovals.get(workspace)?.some(({ at, rejoinedAt, rejoinedNumber }) => {
      if (interval < at) return false;
      if (typeof cutoff === "number") return rejoinedAt === null || rejoinedAt >= cutoff || interval < intervalAt(rejoinedAt);
      return rejoinedNumber === null || rejoinedNumber >= cutoff.beforeNumber || interval < intervalAt(rejoinedAt!);
    }) ?? false;
  return ({ workspace, session, interval }) => {
    if (session === null) return { workspace, thread: null };
    if (workspace !== null) return byWorkspace.get(`${workspace}/${session}`) ?? { workspace, thread: null };
    // A coding agent can use a key that its workspace did not name when it joined.
    return bySession.get(session)?.findLast((one) => !isRemoved(one.workspace, interval)) ?? { workspace: null, thread: null };
  };
}

/** When what a charge was for can have changed, also across removal and rejoin gaps for an unregistered key, and when a budget ended, from which on the work of its owner can count by its type. */
function changesBy(sessions: readonly KnownSession[], byWorkspaceRemovals: ReadonlyMap<string, readonly WorkspaceRemoval[]>, time: Seconds, history: History, ends: readonly Seconds[]): ChangesOf {
  const { byWorkspace, bySession } = indexSessions(sessions);
  const withEnds = (times: readonly Seconds[]): readonly Seconds[] => (ends.length === 0 ? times : [...new Set([...times, ...ends])].sort((one, other) => one - other));
  const own = ({ workspace, session }: Parameters<ChangesOf>[0]): readonly Seconds[] => {
    if (session === null) return history.changes({ workspace, thread: null });
    if (workspace !== null) return history.changes(byWorkspace.get(`${workspace}/${session}`) ?? { workspace, thread: null });
    const candidates = bySession.get(session);
    if (candidates === undefined) return [];
    const times = candidates.flatMap((one) => [
      ...history.changes(one),
      ...(byWorkspaceRemovals.get(one.workspace) ?? []).flatMap(({ at, rejoinedAt }) => [intervalFrom(at), ...(rejoinedAt !== null && rejoinedAt < time ? [intervalAt(rejoinedAt)] : [])]),
    ]);
    return [...new Set(times)].sort((one, other) => one - other);
  };
  return (charge) => withEnds(own(charge));
}

/**
 * Settles removed workspaces' open-period charges once, up to `until` (and within `[onlyFrom, until)` when backfilling
 * earlier intervals). Each settled charge records whose it was and what it was for at the removal, so nothing later
 * changes it.
 */
export function settleRemovals(store: Pick<Store, "removals" | "removedCharges" | "usageEntries" | "recordRemovedCharges" | "threadSessions" | "workspacesBefore" | "scheduledThreads">, labels: Pick<Labels, "historyBefore">, until: Seconds, onlyFrom?: Seconds): void {
  if (until <= 0) return;
  const removals = store.removals();
  if (removals.length === 0) return;
  let allCharges: RemovedCharge[] | undefined;
  let sessions: KnownSession[] | undefined;
  for (const rem of removals) {
    const closeAt = intervalFrom(rem.at);
    const to = Math.min(until, closeAt);
    const from = onlyFrom ?? (rem.settledTo ?? 0);
    if (to <= from) continue;
    // A removal already undone before its own interval ended is never active at any interval end.
    if (rem.undoneAt !== null && rem.undoneAt < closeAt) {
      if (onlyFrom === undefined) store.recordRemovedCharges(rem.change, to, []);
      continue;
    }
    allCharges ??= store.removedCharges();
    sessions ??= store.threadSessions();
    const earlier = removals.filter(({ number, undoneNumber }) => number < rem.number && (undoneNumber === null || undoneNumber > rem.number));
    const settledBefore = indexRemoved(allCharges, earlier);
    const workspaceOf = store.workspacesBefore(rem.number);
    const whoOf = whoseBy(sessions.filter(({ sinceNumber }) => sinceNumber < rem.number), Map.groupBy(earlier, ({ workspace }) => workspace), { beforeNumber: rem.number });
    const history = labels.historyBefore(rem.number);
    const rows: Omit<RemovedCharge, "change">[] = [];
    const scheduled = store.scheduledThreads();
    for (const entry of store.usageEntries(from, to)) {
      if (settledBefore.has(chargeKey(entry))) continue;
      const who = whoOf({ ...entry, workspace: workspaceOf(entry) });
      if (who.workspace !== rem.workspace) continue;
      const isScheduled = who.thread !== null && history.ancestorsOf(rem.workspace, who.thread).some((id) => scheduled.has(JSON.stringify([rem.workspace, id])));
      rows.push({ scheduled: isScheduled, interval: entry.interval, client: entry.client ?? "", session: entry.session ?? "", workspace: who.workspace, thread: who.thread, purpose: history.at(who, entry.interval) });
    }
    store.recordRemovedCharges(rem.change, onlyFrom === undefined ? to : null, rows);
    for (const row of rows) allCharges.push({ change: rem.change, ...row });
  }
}

/** Finds what measured use is for, by whose it is. Settled charges of removed workspaces come first, before all other lookups. */
export const purposesOf = (store: Pick<Store, "threadSessions" | "removals" | "removedCharges" | "removedNow" | "scheduledThreads" | "budgetEnds">, labels: Pick<Labels, "histories">): Purposes => {
  let kept: { readonly now: string | null; readonly removals: WorkspaceRemoval[]; readonly removedAll: RemovedCharge[]; readonly byKey: Map<string, Map<string, RemovedCharge>> } | undefined;
  return () => {
    const now = store.removedNow();
    if (now === null || kept?.now !== now) kept = { now, removals: store.removals(), removedAll: store.removedCharges(), byKey: new Map() };
    const { removals, removedAll, byKey } = kept;
    const [historyBy, sessions, ends] = [labels.histories(), store.threadSessions(), [...new Set(store.budgetEnds().map(intervalAt))]];
    let scheduled: ReadonlySet<string> | undefined;
    /** Mostly nothing became known from one time to the next that is asked for. */
    let last: { readonly history: History; readonly count: number; readonly remKey: string; readonly known: KnownBy } | undefined;
    return (time, said = time) => {
      const history = historyBy(said);
      const count = sessions.findLastIndex(({ since }) => since < time) + 1;
      const active = activeRemovals(removals, said);
      const activeKey = active.map(({ change }) => change).join(",");
      const remKey = active.map(({ change, rejoinedAt }) => `${change}:${rejoinedAt !== null && rejoinedAt < time ? rejoinedAt : ""}`).join(",");
      if (last === undefined || last.count !== count || last.remKey !== remKey || last.history !== history) {
        const knownSessions = sessions.slice(0, count);
        const byWorkspace = Map.groupBy(active, ({ workspace }) => workspace);
        if (!byKey.has(activeKey) && byKey.size > 3) byKey.delete(byKey.keys().next().value!);
        const removed = byKey.getOrInsertComputed(activeKey, () => indexRemoved(removedAll, active));
        const fallbackWho = whoseBy(knownSessions, byWorkspace, time);
        const settledOf: KnownBy["settledOf"] = (charge) => (charge.client === undefined ? null : (removed.get(chargeKey(charge)) ?? null));
        const whoseOf: WhoseOf = (charge) => {
          const fixed = settledOf(charge);
          return fixed === null ? fallbackWho(charge) : { workspace: fixed.workspace, thread: fixed.thread };
        };
        const baseApart = between(changesBy(knownSessions, byWorkspace, time, history, ends));
        const apart: KnownBy["apart"] = (charge) => {
          const fixed = settledOf(charge);
          return fixed === null ? baseApart(charge) : `r:${ends.findLast((end) => end <= charge.interval) ?? ""}\n${fixed.change}\n${fixed.workspace}\n${fixed.thread ?? ""}\n${fixed.purpose.owner ?? ""}\n${fixed.purpose["work-type"] ?? ""}\n${fixed.purpose.operator ?? ""}`;
        };
        const purposeOf: KnownBy["purposeOf"] = (charge) => {
          const fixed = settledOf(charge);
          return fixed === null ? history.at(fallbackWho(charge), charge.interval) : fixed.purpose;
        };
        const isScheduled: KnownBy["isScheduled"] = (charge) => {
          const fixed = settledOf(charge) as RemovedCharge | null;
          if (fixed !== null) return fixed.scheduled;
          const { workspace, thread } = fallbackWho(charge);
          scheduled ??= store.scheduledThreads();
          return workspace !== null && thread !== null && history.ancestorsOf(workspace, thread).some((id) => scheduled!.has(JSON.stringify([workspace, id])));
        };
        last = { history, count, remKey, known: { whoseOf, apart, purposeOf, ancestorsOf: (workspace, thread) => history.ancestorsOf(workspace, thread), settledOf, isScheduled } };
      }
      return last.known;
    };
  };
};
