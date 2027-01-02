import { NEARLY } from "../budgets/payments.ts";
import type { KnownProvider, PoolId, StartId, WorkType } from "../interface/v0-2/http-api.generated.ts";
import { ancestorsFrom, asIfSaid, labelNow, type Covers, type Facts } from "../labels/labels.ts";
import type { Corrections } from "../pools/limits.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { LabelPart, Place } from "../store/store.ts";
import { decide, NOTHING, otherProvider, roomOn, type Decision, type Stands } from "./decisions.ts";
import type { PoolNow } from "./standing.ts";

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

/** Optional start and automation context for a turn: matched start ID, run ID, message ID, automation flag, live reserved pools, and pending start label. */
export interface TurnStartContext {
  readonly startId?: StartId | null;
  readonly run?: string | null;
  readonly messageId?: string | null;
  readonly isAutomation?: boolean;
  readonly reservedPools?: ReadonlySet<PoolId>;
  /** Without an owner, that is what holds for the thread. */
  readonly label?: { readonly owner?: string | null; readonly workType: WorkType | null };
}

/** What a start says of its thread counts before it is written there. When it names no owner, its type of work and its place say one. */
export const withStart = (facts: Facts, workspace: string, thread: string, start: TurnStartContext | null | undefined): Facts =>
  start?.label === undefined ? facts : asIfSaid(facts, workspace, thread, { ...(start.label.owner === undefined ? {} : { owner: start.label.owner }), "work-type": start.label.workType });

/**
 * One answer to "what blocks this thread now", shared by the hook, holds, going on, `turn.check`, and `thread`.
 * Nothing blocks when no limits are set, when the workspace is not held to budgets, when what Broam knows is at
 * least ten minutes old, or when the provider is unknown.
 */
export function blockersOf(
  { standing, covers, now, held, place, said, corrections }: BlockersFacts,
  { workspace, thread, provider, model, start }: { readonly workspace: string; readonly thread: string; readonly provider: KnownProvider | null; readonly model: string | null; readonly start?: TurnStartContext },
): Decision {
  if (provider === null || !standing.isLimited || !held.has(workspace) || !isCurrentStanding(standing, now)) return NOTHING;
  const { owner, "work-type": type } = labelNow(workspace, thread, withStart({ covers, place, said }, workspace, thread, start));
  const ancestors = ancestorsFrom(workspace, thread, place);
  return decide(
    standing,
    {
      owner: owner.value,
      "work-type": type.value,
      provider,
      model,
      isHeld: true,
      ...(start?.isAutomation === true ? { isAutomation: true } : {}),
      ...(start?.startId === undefined ? {} : { startId: start.startId }),
      ...(start?.reservedPools === undefined || start.reservedPools.size === 0 ? {} : { reservedPools: start.reservedPools }),
      ...(start?.run === undefined ? {} : { run: start.run }),
      ...(start?.messageId === undefined ? {} : { messageId: start.messageId }),
      thread: { workspace, thread },
      ancestors,
    },
    corrections,
  );
}

/** Whether a thread has room on a target provider/model without taking from the reserve, by the same freshness and label rules as `blockersOf`. */
export function roomOnOf(
  { standing, covers, now, held, place, said, corrections }: BlockersFacts,
  { workspace, thread, provider, model, isAutomation = false, messageId = null }: { readonly workspace: string; readonly thread: string; readonly provider: KnownProvider | null; readonly model: string | null; readonly isAutomation?: boolean; readonly messageId?: string | null },
  minLeft: number = NEARLY,
): { readonly pool: PoolNow; readonly left: number; readonly decision: Decision } | null {
  if (provider === null || !standing.isLimited || !held.has(workspace) || !isCurrentStanding(standing, now)) return null;
  const { owner, "work-type": type } = labelNow(workspace, thread, { covers, place, said });
  const ancestors = ancestorsFrom(workspace, thread, place);
  return roomOn(standing, { owner: owner.value, "work-type": type.value, provider, model, ...(isAutomation ? { isAutomation: true } : {}), ...(messageId === null ? {} : { messageId }), thread: { workspace, thread }, ancestors }, corrections, minLeft);
}

/** Picks the best candidate on another provider where a thread has room without taking from the reserve, shared by `thread`, `turn.check` and automatic moves. */
export function otherProviderOf<One extends { readonly provider: KnownProvider; readonly model: string | null }>(
  { standing, covers, now, held, place, said, corrections }: BlockersFacts,
  { workspace, thread, provider, isAutomation = false }: { readonly workspace: string; readonly thread: string; readonly provider: KnownProvider | null; readonly isAutomation?: boolean },
  candidates: readonly One[],
  minLeft: number = 1,
): (One & { readonly pool: PoolNow; readonly left: number; readonly decision: Decision }) | null {
  if (!standing.isLimited || !held.has(workspace) || !isCurrentStanding(standing, now)) return null;
  const { owner, "work-type": type } = labelNow(workspace, thread, { covers, place, said });
  const ancestors = ancestorsFrom(workspace, thread, place);
  return otherProvider(standing, { owner: owner.value, "work-type": type.value, ...(isAutomation ? { isAutomation: true } : {}), thread: { workspace, thread }, ancestors }, provider, candidates, corrections, minLeft);
}
