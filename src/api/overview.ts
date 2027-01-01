import type { FinishedEpic, HeldThread, Override, Overview } from "../interface/http-api.generated.ts";
import { sourceOf } from "../labels/labels.ts";
import { providerName } from "../pools/limits.ts";
import { budgetsPage, modelsInUse, resetView, type Known as KnownPage } from "./budgets-page.ts";
import { choices, type Known as KnownChoices } from "./choices.ts";
import { environmentViews, joinCommand, type KnownWorkspace } from "./environments.ts";
import { plannedEpics } from "./estimates.ts";
import { unreadView } from "./words.ts";

export interface Known extends Omit<KnownPage, "environments">, KnownChoices {
  readonly workspaces: readonly KnownWorkspace[];
  readonly heldThreads: readonly HeldThread[];
  readonly overrides: readonly Override[];
  readonly finished: readonly FinishedEpic[];
  readonly address: string;
}

/** Everything on the one page that the plugin of Broam 0.1 has, put together from what the four pages read. It goes once the plugin asks for it no more. */
export function overview(known: Known): Overview {
  const { standing: { measured, division }, covers, corrections, use, workspaces } = known;
  const { providers: _, environments: __, division: divided, ...page } = budgetsPage({ ...known, environments: workspaces.length });
  const { "work-types": types, "thread-groups": groups, environments, workflows } = choices(known, undefined, Infinity);
  return {
    ...page,
    division: { ...divided, budgets: divided.budgets.map((budget) => ({ ...budget, covers: [...covers].filter(([, owner]) => owner === budget.id).map(([key]) => sourceOf(key)) })) },
    "join-command": joinCommand(known.address),
    planned: plannedEpics(division, known.standing.estimates, known.estimates),
    finished: known.finished,
    "work-types": types.map(({ "work-type": type, used }) => ({ "work-type": type, used })),
    workspaces: environmentViews(workspaces, use).map((workspace) => {
      const { "covered-by": coveredBy, projects } = environments.find(({ id }) => id === workspace.id)!;
      return { ...workspace, "covered-by": coveredBy, projects };
    }),
    "thread-groups": groups,
    unjoined: use.clients.names().map((client) => ({ "client-id": client, used: use.clients.of(client) })),
    "held-threads": known.heldThreads,
    workflows,
    resets: known.heldResets.map(resetView),
    overrides: known.overrides,
    "unread-providers": unreadView(measured.unread),
    "accounts-left-out": measured.accountsLeftOut.map(({ provider, accounts }) => ({ provider: { id: provider, name: providerName(provider) }, accounts })),
    operators: use.operators.names().map((operator) => ({ operator, used: use.operators.of(operator) })),
    models: modelsInUse(measured, corrections).filter((one) => !one["draws-on-a-pool"] || !one["has-a-price"]).map(({ provider: _, ...one }) => one),
  };
}
