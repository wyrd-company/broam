import { NEARLY } from "../budgets/payments.ts";
import type { KnownProvider, StartId } from "../interface/v0-2/http-api.generated.ts";
import type { Attributions, StartFacts } from "../labels/attribution.ts";
import { ancestorsFrom } from "../labels/labels.ts";
import type { Corrections } from "../pools/limits.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import type { Place } from "../store/store.ts";
import { decide, NOTHING, roomOn, type Asked, type Decision, type Stands } from "./decisions.ts";
import type { PoolNow } from "./standing.ts";

/** How old what the background worked out can be before Broam acts as if it had stopped. It is worked out every minute. */
export const BEHIND = 10 * MINUTE;

/** Whether what Broam knows is current enough to hold threads and block turns. */
export const isCurrentStanding = (standing: Pick<Stands, "at">, now: Seconds): boolean => now - standing.at < BEHIND;

export interface BlockersFacts {
  readonly standing: Stands;
  readonly now: Seconds;
  /** The workspaces that budgets hold. */
  readonly held: ReadonlySet<string>;
  readonly place: (workspace: string, thread: string) => Place | undefined;
  /** What each thread counts for. */
  readonly by: Attributions;
  readonly corrections: Corrections;
}

/** Optional start and automation context for a turn: matched start ID, run ID, message ID, automation flag, and what the start says of its thread. */
export interface TurnStartContext {
  readonly startId?: StartId | null;
  readonly run?: string | null;
  readonly messageId?: string | null;
  readonly isAutomation?: boolean;
  /** What the start says of its thread, as long as that is not written there. */
  readonly start?: StartFacts;
}

/** What a thread counts for, and its type of work, with what the start of its run says of it before that is written there. */
export function placeOf(by: Attributions, workspace: string, thread: string, start?: StartFacts): Pick<Asked, "budget" | "slice" | "work-type"> {
  const { budget, slice } = start === undefined ? by.of(workspace, thread) : by.ofStart(workspace, start);
  return { budget: budget.id, slice: slice?.id ?? null, "work-type": start?.workType ?? by.reportedType(workspace, thread) };
}

/**
 * One answer to "what blocks this thread now", shared by the hook, holds, going on, `turn.check`, and `thread`.
 * Nothing blocks when no limits are set, when the workspace is not held to budgets, when what Broam knows is at
 * least ten minutes old, or when the provider is unknown.
 */
export function blockersOf(
  { standing, now, held, place, by, corrections }: BlockersFacts,
  { workspace, thread, provider, model, start }: { readonly workspace: string; readonly thread: string; readonly provider: KnownProvider | null; readonly model: string | null; readonly start?: TurnStartContext },
): Decision {
  if (provider === null || !standing.isLimited || !held.has(workspace) || !isCurrentStanding(standing, now)) return NOTHING;
  return decide(
    standing,
    {
      ...placeOf(by, workspace, thread, start?.start),
      provider,
      model,
      isHeld: true,
      ...(start?.isAutomation === true ? { isAutomation: true } : {}),
      ...(start?.startId === undefined ? {} : { startId: start.startId }),
      ...(start?.run === undefined ? {} : { run: start.run }),
      ...(start?.messageId === undefined ? {} : { messageId: start.messageId }),
      thread: { workspace, thread },
      ancestors: ancestorsFrom(workspace, thread, place),
    },
    corrections,
  );
}

/** Whether a thread has room on a provider and model that a person picked, without taking from the reserve, by the same rules as `blockersOf`. */
export function roomOnOf(
  { standing, now, held, place, by, corrections }: BlockersFacts,
  { workspace, thread, provider, model, isAutomation = false, messageId = null }: { readonly workspace: string; readonly thread: string; readonly provider: KnownProvider | null; readonly model: string | null; readonly isAutomation?: boolean; readonly messageId?: string | null },
  minLeft: number = NEARLY,
): ReturnType<typeof roomOn> {
  if (provider === null || !standing.isLimited || !held.has(workspace) || !isCurrentStanding(standing, now)) return null;
  return roomOn(standing, { ...placeOf(by, workspace, thread), provider, model, ...(isAutomation ? { isAutomation: true } : {}), ...(messageId === null ? {} : { messageId }), thread: { workspace, thread }, ancestors: ancestorsFrom(workspace, thread, place) }, corrections, minLeft);
}

/** The other provider with the most left for a thread, which a page offers a person. Broam itself moves nothing. */
export function otherProviderOf<One extends { readonly provider: KnownProvider; readonly model: string | null }>(
  facts: BlockersFacts,
  { workspace, thread, provider }: { readonly workspace: string; readonly thread: string; readonly provider: KnownProvider | null },
  candidates: readonly One[],
  minLeft: number = 1,
): (One & { readonly pool: PoolNow; readonly left: number; readonly decision: Decision }) | null {
  const open = candidates.flatMap((one) => {
    const room = one.provider === provider ? null : roomOnOf(facts, { workspace, thread, provider: one.provider, model: one.model }, minLeft);
    return room === null ? [] : [{ ...one, ...room }];
  });
  return open.length === 0 ? null : open.reduce((best, next) => (next.left > best.left + NEARLY ? next : best));
}
