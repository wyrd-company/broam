import type { WhoseOf } from "../pools/pools.ts";
import type { Store } from "../store/store.ts";

/**
 * Finds whose measured use is, by what is known now. A conversation is its thread's. One that no thread has is the
 * workspace's that has the client key, and moves to the thread when one appears.
 */
export function whose(store: Store): WhoseOf {
  const workspaceOf = new Map(store.workspaces().flatMap(({ id, clients }) => clients.map((client) => [client, id] as const)));
  const threads = new Map<string, { readonly workspace: string; readonly thread: string }>();
  for (const { workspace, session, thread } of store.threadSessions()) {
    threads.set(`${workspace}/${session}`, { workspace, thread });
    // The workspace may have had another key when the conversation ran.
    threads.set(session, { workspace, thread });
  }
  return ({ client, session }) => {
    const workspace = client === null ? null : workspaceOf.get(client) ?? null;
    return (session === null ? undefined : threads.get(workspace === null ? session : `${workspace}/${session}`)) ?? { workspace, thread: null };
  };
}
