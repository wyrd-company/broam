import type { After, CodingAgentState, EnvironmentsPage, KnownProvider, Workspace as View } from "../interface/http-api.generated.ts";
import type { UnreadProvider } from "../pools/pools.ts";
import { DAY, type Seconds } from "../pools/types.ts";
import type { ProviderInstanceInfo } from "../sources/t3code.ts";
import type { Store, Workspace } from "../store/store.ts";
import type { InstanceSeen } from "../turns/asking.ts";
import { unreadViews } from "./budgets.ts";
import { inParts, list } from "./parts.ts";
import { time, timeOrNull } from "./words.ts";

const cents = (usd: number): number => Math.round(usd * 100) / 100;

/** A workspace with what is known where its server is followed. */
export type KnownWorkspace = Workspace & { readonly unreachableSince: Seconds | null; readonly instances: readonly InstanceSeen[]; readonly drivers: Readonly<Record<string, KnownProvider>>; readonly catalog?: readonly ProviderInstanceInfo[] };

export interface Known {
  readonly store: Store;
  readonly now: Seconds;
  readonly caller: string;
  readonly xolotlSilentSince: Seconds | null;
  /** The address that the call came to. */
  readonly address: string;
  readonly unread: readonly UnreadProvider[];
  readonly workspaces: readonly KnownWorkspace[];
}

/** A single turn that went ahead says nothing about the next one. From the second on, somebody has to look at the agent. */
export const isNotAsking = ({ unasked }: InstanceSeen): boolean => unasked > 1;

/** What the Environments page shows: first the environments with a problem, and then the others by name. */
export function environmentsPage({ store, now, caller, xolotlSilentSince, address, unread, workspaces }: Known, after: After | undefined): EnvironmentsPage {
  const hasProblem = ({ unreachableSince, held, instances }: KnownWorkspace): boolean => unreachableSince !== null || (held && instances.some(isNotAsking));
  const inOrder = workspaces.toSorted((one, other) => Number(hasProblem(other)) - Number(hasProblem(one)) || one.name.localeCompare(other.name, "en"));

  const sessionSet = new Set(store.threadSessions().map((s) => `${s.workspace}\n${s.session}`));
  const outsideByWs = new Map<string, number>();
  const unjoinedByClient = new Map<string, number>();
  for (const row of store.books.spent(now - 7 * DAY, now + 1)) {
    const usd = row.price;
    if (row.workspace === null) {
      if (row.client !== null) unjoinedByClient.set(row.client, (unjoinedByClient.get(row.client) ?? 0) + usd);
    } else if (row.session === null || !sessionSet.has(`${row.workspace}\n${row.session}`)) {
      outsideByWs.set(row.workspace, (outsideByWs.get(row.workspace) ?? 0) + usd);
    }
  }

  const envViews: View[] = inOrder.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    address: workspace.address,
    "client-ids": workspace.clients,
    held: workspace.held,
    "unreachable-since": timeOrNull(workspace.unreachableSince),
    "coding-agents": workspace.instances.map(agentView),
    "without-thread-7d-usd": cents(outsideByWs.get(workspace.id) ?? 0),
  }));

  const unjoined = [...unjoinedByClient.entries()]
    .filter(([, usd]) => usd > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([clientId, usd]) => ({ "client-id": clientId, "spent-7d-usd": cents(usd) }));

  const beside = { at: time(now), caller, "xolotl-silent-since": timeOrNull(xolotlSilentSince), "join-command": joinCommand(address), "unread-providers": unreadViews(unread) };
  return {
    ...beside,
    ...inParts(
      {
        environments: list(envViews, ({ id }) => id),
        unjoined: list(unjoined, (one) => one["client-id"]),
      },
      after,
      beside,
    ),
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
