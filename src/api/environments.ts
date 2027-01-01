import type { KnownProvider, Workspace as View } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { ProviderInstanceInfo } from "../sources/t3code.ts";
import type { Workspace } from "../store/store.ts";
import type { InstanceSeen } from "../turns/asking.ts";
import type { InUse } from "./use.ts";
import { timeOrNull } from "./words.ts";

/** A workspace with what is known where its server is followed. */
export type KnownWorkspace = Workspace & { readonly unreachableSince: Seconds | null; readonly instances: readonly InstanceSeen[]; readonly drivers: Readonly<Record<string, KnownProvider>>; readonly catalog?: readonly ProviderInstanceInfo[] };

/** The command that makes a workspace join or its hook work again, with the address that a call came to. */
export const joinCommand = (address: string): string => `npx @wyrd-company/broam-hook setup ${address}`;

const agentView = ({ instance, name, provider, state, unasked, since }: InstanceSeen): View["coding-agents"][number] => ({ "provider-instance": instance, name, provider, state, "turns-without-asking": unasked, since: timeOrNull(since) });

export const environmentViews = (workspaces: readonly KnownWorkspace[], use: InUse): Omit<View, "covered-by" | "projects">[] => workspaces.map((workspace) => ({
  id: workspace.id,
  name: workspace.name,
  address: workspace.address,
  "client-ids": workspace.clients,
  held: workspace.held,
  "unreachable-since": timeOrNull(workspace.unreachableSince),
  "coding-agents": workspace.instances.map(agentView),
  "without-thread": use.outsideThreads.of(workspace.id),
}));
