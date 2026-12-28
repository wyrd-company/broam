import type { WhoseOf } from "../pools/pools.ts";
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
