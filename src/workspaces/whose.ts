import type { History, Labels } from "../labels/labels.ts";
import { between, type ChangesOf } from "../pools/measure.ts";
import type { KnownBy, Purposes, WhoseOf } from "../pools/pools.ts";
import { intervalAt, intervalFrom, type Seconds } from "../pools/types.ts";
import type { KnownSession, Store, WorkspaceSpan } from "../store/store.ts";

/**
 * Finds whose measured use is, by what is known now. A conversation is its thread's. One that no thread has is the
 * workspace's that had the client key then, and moves to the thread when one appears.
 */
export const whose = (store: Pick<Store, "threadSessions" | "workspaceSpans">): WhoseOf => whoseBy(store.threadSessions(), Map.groupBy(store.workspaceSpans(), ({ workspace }) => workspace));

/** Whether a workspace was joined for an interval: up to the end of the interval in which it was removed. */
function wasJoined(spans: readonly WorkspaceSpan[] | undefined, interval: Seconds): boolean {
  if (spans === undefined || spans.length === 0) return false;
  if (interval < spans[0]!.since) return spans[0]!.until === null || interval < spans[0]!.until;
  return spans.some(({ since, until }) => intervalAt(since) <= interval && (until === null || interval < until));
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

function whoseBy(sessions: readonly KnownSession[], spans: ReadonlyMap<string, readonly WorkspaceSpan[]>): WhoseOf {
  const { byWorkspace, bySession } = indexSessions(sessions);
  return ({ workspace, session, interval }) => {
    if (session === null) return { workspace, thread: null };
    if (workspace !== null) return byWorkspace.get(`${workspace}/${session}`) ?? { workspace, thread: null };
    // A coding agent can use a key that its workspace did not name when it joined.
    return bySession.get(session)?.findLast((one) => wasJoined(spans.get(one.workspace), interval)) ?? { workspace: null, thread: null };
  };
}

/** When what a charge was for can have changed, also across removal and rejoin boundaries for an unregistered key. */
function changesBy(sessions: readonly KnownSession[], spans: ReadonlyMap<string, readonly WorkspaceSpan[]>, history: History): ChangesOf {
  const { byWorkspace, bySession } = indexSessions(sessions);
  return ({ workspace, session }) => {
    if (session === null) return history.changes({ workspace, thread: null });
    if (workspace !== null) return history.changes(byWorkspace.get(`${workspace}/${session}`) ?? { workspace, thread: null });
    const candidates = bySession.get(session);
    if (candidates === undefined) return [];
    const times = candidates.flatMap((one) => [
      ...history.changes(one),
      ...(spans.get(one.workspace) ?? []).flatMap(({ since, until }) => [intervalAt(since), ...(until === null ? [] : [intervalFrom(until)])]),
    ]);
    return [...new Set(times)].sort((one, other) => one - other);
  };
}

/** Finds what measured use is for, by whose it is. */
export const purposesOf = (store: Pick<Store, "threadSessions" | "workspaceSpans">, labels: Pick<Labels, "histories">): Purposes => () => {
  const [historyBy, sessions, spans] = [labels.histories(), store.threadSessions(), Map.groupBy(store.workspaceSpans(), ({ workspace }) => workspace)];
  /** Mostly nothing became known from one time to the next that is asked for. */
  let last: { readonly history: History; readonly count: number; readonly known: KnownBy } | undefined;
  return (time, said = time) => {
    const history = historyBy(said);
    const count = sessions.findLastIndex(({ since }) => since < time) + 1;
    if (last === undefined || last.count !== count || last.history !== history) {
      const knownSessions = sessions.slice(0, count);
      const whoseOf = last?.count === count ? last.known.whoseOf : whoseBy(knownSessions, spans);
      last = {
        history,
        count,
        known: {
          whoseOf,
          apart: between(changesBy(knownSessions, spans, history)),
          purposeOf: (charge) => history.at(whoseOf(charge), charge.interval),
          ancestorsOf: (workspace, thread) => history.ancestorsOf(workspace, thread),
        },
      };
    }
    return last.known;
  };
};
