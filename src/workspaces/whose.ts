import type { Labels } from "../labels/labels.ts";
import type { Purposes, WhoseOf } from "../pools/pools.ts";
import type { Store } from "../store/store.ts";

/**
 * Finds whose measured use is, by what is known now. A conversation is its thread's. One that no thread has is the
 * workspace's that had the client key then, and moves to the thread when one appears.
 */
export function whose(store: Pick<Store, "threadSessions">): WhoseOf {
  const threads = new Map<string, { readonly workspace: string; readonly thread: string }>();
  for (const { workspace, session, thread } of store.threadSessions()) {
    threads.set(`${workspace}/${session}`, { workspace, thread });
    // A coding agent can use a key that its workspace did not name when it joined.
    threads.set(session, { workspace, thread });
  }
  return ({ workspace, session }) => (session === null ? undefined : threads.get(workspace === null ? session : `${workspace}/${session}`)) ?? { workspace, thread: null };
}

/** Finds what measured use is for, by whose it is. */
export const purposesOf = (store: Pick<Store, "threadSessions">, labels: Pick<Labels, "history">): Purposes => ({
  whoseOf: () => whose(store),
  changes: () => {
    const [history, whoseOf] = [labels.history(), whose(store)];
    return (charge) => history.changes(whoseOf(charge));
  },
  asOf: (time) => {
    const [history, whoseOf] = [labels.history(time), whose(store)];
    return (charge) => history.at(whoseOf(charge), charge.interval);
  },
});
