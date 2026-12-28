import type { WhoseOf } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import type { KeyOwner, Store } from "../store/store.ts";

/**
 * Finds whose measured use is, by what is known now. A conversation is its thread's. One that no thread has is the
 * workspace's that had the client key then, and moves to the thread when one appears.
 */
export function whose(store: Pick<Store, "keyOwners" | "threadSessions">): WhoseOf {
  const owners = Map.groupBy(store.keyOwners(), ({ client }) => client);
  const threads = new Map<string, { readonly workspace: string; readonly thread: string }>();
  for (const { workspace, session, thread } of store.threadSessions()) {
    threads.set(`${workspace}/${session}`, { workspace, thread });
    // A coding agent can use a key that its workspace did not name when it joined.
    threads.set(session, { workspace, thread });
  }
  return ({ client, session, interval }) => {
    const workspace = client === null ? null : ownerAt(owners.get(client) ?? [], interval);
    return (session === null ? undefined : threads.get(workspace === null ? session : `${workspace}/${session}`)) ?? { workspace, thread: null };
  };
}

/** The workspace that had a key at a time. What was used before a workspace had it, and while no other did, is that workspace's too. The owners are in the order of time. */
function ownerAt(owners: readonly KeyOwner[], at: Seconds): string | null {
  return (owners.findLast(({ since, until }) => since <= at && (until === null || at < until)) ?? owners.find(({ since }) => since > at))?.workspace ?? null;
}
