import type { History, Labels } from "../labels/labels.ts";
import { between } from "../pools/measure.ts";
import type { KnownBy, Purposes, WhoseOf } from "../pools/pools.ts";
import type { KnownSession, Store } from "../store/store.ts";

/**
 * Finds whose measured use is, by what is known now. A conversation is its thread's. One that no thread has is the
 * workspace's that had the client key then, and moves to the thread when one appears.
 */
export const whose = (store: Pick<Store, "threadSessions" | "workspaces">): WhoseOf => whoseBy(store.threadSessions(), new Set(store.workspaces().map(({ id }) => id)));

function whoseBy(sessions: readonly KnownSession[], joined: ReadonlySet<string>): WhoseOf {
  const threads = new Map<string, { readonly workspace: string; readonly thread: string }>();
  for (const { workspace, session, thread } of sessions) {
    threads.set(`${workspace}/${session}`, { workspace, thread });
    // A coding agent can use a key that its workspace did not name when it joined.
    if (joined.has(workspace)) threads.set(session, { workspace, thread });
  }
  return ({ workspace, session }) => (session === null ? undefined : threads.get(workspace === null ? session : `${workspace}/${session}`)) ?? { workspace, thread: null };
}

/** Finds what measured use is for, by whose it is. */
export const purposesOf = (store: Pick<Store, "threadSessions" | "workspaces">, labels: Pick<Labels, "histories">): Purposes => () => {
  const [historyBy, sessions, joined] = [labels.histories(), store.threadSessions(), new Set(store.workspaces().map(({ id }) => id))];
  /** Mostly nothing became known from one time to the next that is asked for. */
  let last: { readonly history: History; readonly count: number; readonly known: KnownBy } | undefined;
  return (time, said = time) => {
    const history = historyBy(said);
    const count = sessions.findLastIndex(({ since }) => since < time) + 1;
    if (last === undefined || last.count !== count || last.history !== history) {
      const whoseOf = last?.count === count ? last.known.whoseOf : whoseBy(sessions.slice(0, count), joined);
      last = {
        history,
        count,
        known: {
          whoseOf,
          apart: between((charge) => history.changes(whoseOf(charge))),
          purposeOf: (charge) => history.at(whoseOf(charge), charge.interval),
          ancestorsOf: (workspace, thread) => history.ancestorsOf(workspace, thread),
        },
      };
    }
    return last.known;
  };
};
