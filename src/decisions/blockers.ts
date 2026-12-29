import type { KnownProvider } from "../interface/http-api.generated.ts";
import { ancestorsFrom, labelNow, type Covers } from "../labels/labels.ts";
import type { Corrections } from "../pools/limits.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { LabelPart, Place } from "../store/store.ts";
import { decide, NOTHING, type Decision, type Stands } from "./decisions.ts";

/** How old what the background worked out can be before Broam acts as if it had stopped. It is worked out every minute. */
export const BEHIND = 10 * MINUTE;

/** Whether what Broam knows is current enough to hold threads and block turns. */
export const isCurrentStanding = (standing: Pick<Stands, "at">, now: Seconds): boolean => now - standing.at < BEHIND;

export interface BlockersFacts {
  readonly standing: Stands;
  readonly covers: Covers;
  readonly now: Seconds;
  /** The workspaces that budgets hold. */
  readonly held: ReadonlySet<string>;
  readonly place: (workspace: string, thread: string) => Place | undefined;
  readonly said: (workspace: string, thread: string, part: LabelPart) => string | undefined;
  readonly corrections: Corrections;
}

/**
 * One answer to "what blocks this thread now", shared by the hook, holds, going on, `turn.check`, and `thread`.
 * Nothing blocks when no limits are set, when the workspace is not held to budgets, when what Broam knows is at
 * least ten minutes old, or when the provider is unknown.
 */
export function blockersOf(
  { standing, covers, now, held, place, said, corrections }: BlockersFacts,
  { workspace, thread, provider, model }: { readonly workspace: string; readonly thread: string; readonly provider: KnownProvider | null; readonly model: string | null },
): Decision {
  if (provider === null || !standing.isLimited || !held.has(workspace) || !isCurrentStanding(standing, now)) return NOTHING;
  const { owner, "work-type": type } = labelNow(workspace, thread, { covers, place, said });
  const ancestors = ancestorsFrom(workspace, thread, place);
  return decide(standing, { owner: owner.value, "work-type": type.value, provider, model, isHeld: true, thread: { workspace, thread }, ancestors }, corrections);
}
