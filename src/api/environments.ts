import type { After, CodingAgentState, EnvironmentsPage, KnownProvider, PoolRef, Workspace as View } from "../interface/v0-2/http-api.generated.ts";
import type { UnreadProvider } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import type { ProviderInstanceInfo } from "../sources/t3code.ts";
import type { Workspace } from "../store/store.ts";
import type { InstanceSeen } from "../turns/asking.ts";
import { inParts, list } from "./parts.ts";
import type { InUse } from "./use.ts";
import { time, timeOrNull, unreadView } from "./words.ts";

/** A workspace with what is known where its server is followed. */
export type KnownWorkspace = Workspace & { readonly unreachableSince: Seconds | null; readonly instances: readonly InstanceSeen[]; readonly drivers: Readonly<Record<string, KnownProvider>>; readonly catalog?: readonly ProviderInstanceInfo[] };

export interface Known {
  readonly now: Seconds;
  readonly caller: string;
  readonly revision: number;
  readonly xolotlSilentSince: Seconds | null;
  /** The address that the call came to. */
  readonly address: string;
  readonly unread: readonly UnreadProvider[];
  readonly workspaces: readonly KnownWorkspace[];
  readonly use: InUse;
  /** What to call the pools of `use`. */
  readonly pools: readonly PoolRef[];
}

/** A single turn that went ahead says nothing about the next one. From the second on, somebody has to look at the agent. */
export const isNotAsking = ({ unasked }: InstanceSeen): boolean => unasked > 1;

/** What the Environments page shows: first the environments with a problem, and then the others by name. */
export function environmentsPage({ now, caller, revision, xolotlSilentSince, address, unread, workspaces, use, pools }: Known, after: After | undefined): EnvironmentsPage {
  const hasProblem = ({ unreachableSince, held, instances }: KnownWorkspace): boolean => unreachableSince !== null || (held && instances.some(isNotAsking));
  const inOrder = workspaces.toSorted((one, other) => Number(hasProblem(other)) - Number(hasProblem(one)) || one.name.localeCompare(other.name, "en"));
  const beside = { at: time(now), caller, revision, "xolotl-silent-since": timeOrNull(xolotlSilentSince), "join-command": joinCommand(address), "unread-providers": unreadView(unread), pools };
  return {
    ...beside,
    ...inParts({
      environments: list(environmentViews(inOrder, use), ({ id }) => id),
      unjoined: list(use.clients.names().map((client) => ({ "client-id": client, used: use.clients.of(client) })), (one) => one["client-id"]),
    }, after, beside),
  };
}

/** The command that makes a workspace join or its hook work again, with the address that a call came to. */
export const joinCommand = (address: string): string => `npx @wyrd-company/broam-hook setup ${address}`;

export const agentView = ({ instance, name, provider, state, unasked, since, latest, askedAt }: InstanceSeen): CodingAgentState => ({
  "provider-instance": instance,
  name,
  provider,
  state,
  "last-asked-at": timeOrNull(askedAt),
  "turns-without-asking": unasked,
  since: timeOrNull(since),
  "last-without-asking-at": timeOrNull(latest),
});

export const environmentViews = (workspaces: readonly KnownWorkspace[], use: InUse): View[] => workspaces.map((workspace) => ({
  id: workspace.id,
  name: workspace.name,
  address: workspace.address,
  "client-ids": workspace.clients,
  held: workspace.held,
  "unreachable-since": timeOrNull(workspace.unreachableSince),
  "coding-agents": workspace.instances.map(agentView),
  "without-thread": use.outsideThreads.of(workspace.id),
}));
