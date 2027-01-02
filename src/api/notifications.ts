import { NEARLY, usableOf } from "../budgets/payments.ts";
import type { PoolNow } from "../decisions/standing.ts";
import type { BudgetRef, ChangeSetId, Notification, NotificationList, OldLimit, PoolRef, WorkType } from "../interface/http-api.generated.ts";
import { DAY, type Reading, type Seconds } from "../pools/types.ts";
import { resetView, type HeldResets } from "./budgets-page.ts";
import { agentView, isNotAsking, joinCommand, type KnownWorkspace } from "./environments.ts";
import { ROOM, sizeOf } from "./parts.ts";
import { time, timeOrNull } from "./words.ts";

/** The most entries that one answer has. */
const MOST = 200;

/** An expected reset that a reading showed not to have come. */
export interface MissedReset {
  readonly pool: PoolRef;
  readonly expectedAt: Seconds;
  /** The week's own reset. */
  readonly resetsAt: Seconds;
  /** When that was seen. */
  readonly since: Seconds;
}

/** What can need a person, each with since when its cause is so. */
export interface Known {
  readonly now: Seconds;
  readonly caller: string;
  readonly xolotlSilentSince: Seconds | null;
  /** The address that the call came to. */
  readonly address: string;
  /** What the providers hold as far as anybody knows, also while Xolotl does not answer, because only a reading ends an entry. */
  readonly heldResets: HeldResets;
  readonly downSince: (pool: NonNullable<HeldResets[number]["due"]> & { readonly because: "runs-out" }) => Seconds;
  readonly workspaces: readonly KnownWorkspace[];
  readonly missedResets: readonly MissedReset[];
  readonly oldLimits: readonly { readonly limit: OldLimit; readonly since: Seconds }[];
  readonly pendingChangeSets?: readonly { readonly id: ChangeSetId; readonly rationale: string; readonly since: Seconds }[];
  readonly blockedSchedules?: readonly { readonly id: string; readonly budgets: readonly BudgetRef[]; readonly effectiveAt: Seconds }[];
  readonly reviewWorkTypes?: readonly { readonly name: WorkType; readonly since: Seconds }[];
}
type Entry = Omit<Notification, "since"> & { readonly since: Seconds };

/** What needs a person, by kind and then the oldest first. It follows from what is so now, so an entry goes with its cause and nobody has to dismiss one. */
export function notificationList(known: Known): NotificationList {
  const all = [resetsDue, agentsNotAsking, environmentsAway, resetsMissed, limitsLeft, pendingProposals, blockedShares, workTypesToReview].flatMap((entriesOf) =>
    entriesOf(known).sort((one, other) => one.since - other.since || (one.id < other.id ? -1 : 1)),
  );
  const beside = { at: time(known.now), caller: known.caller, "xolotl-silent-since": timeOrNull(known.xolotlSilentSince) };
  const notifications: Notification[] = [];
  let left = ROOM - sizeOf({ ...beside, notifications, more: all.length });
  for (const { since, ...entry } of all.slice(0, MOST)) {
    const one: Notification = { ...entry, since: time(since) };
    left -= sizeOf(one) + 1;
    if (left < 0) break;
    notifications.push(one);
  }
  return { ...beside, notifications, more: all.length - notifications.length };
}

/** Those that refill the same and expire together are one entry, because one claim is as good as another. */
const resetsDue = ({ heldResets, downSince }: Known): Entry[] =>
  [...Map.groupBy(heldResets, ({ provider, refills, expiresAt }) => [provider, refills === null ? "unknown" : refills.toSorted().join("+"), timeOrNull(expiresAt) ?? "never"].join(":"))].flatMap(([key, same]) => {
    const one = same.find(({ due }) => due !== null);
    if (one === undefined) return [];
    const due = one.due!;
    return [{
      id: `reset-due:${key}`,
      kind: "reset-due",
      text: `Claim ${/^[AEIOU]/u.test(one.name) ? "an" : "a"} ${one.name}`,
      since: due.because === "expires" ? due.claimBy - DAY : downSince(due),
      reset: resetView({ ...one, count: same.reduce((sum, { count }) => sum + count, 0) }),
    }];
  });

const isAway = ({ unreachableSince }: KnownWorkspace, now: Seconds): boolean => unreachableSince !== null && unreachableSince <= now - DAY;

const agentsNotAsking = ({ workspaces, now, address }: Known): Entry[] =>
  workspaces.filter((workspace) => workspace.held && !isAway(workspace, now)).flatMap(({ id, name, instances }) =>
    instances.filter(isNotAsking).map((one) => ({
      id: `agent-not-asking:${id}:${one.instance}`,
      kind: "agent-not-asking",
      text: `${one.name} on ${name} isn’t held to budgets`,
      since: one.since!,
      environment: { id, name },
      agent: agentView(one),
      "join-command": joinCommand(address),
    })),
  );

const environmentsAway = ({ workspaces, now }: Known): Entry[] =>
  workspaces.filter((workspace) => isAway(workspace, now)).map(({ id, name, unreachableSince }) => ({
    id: `environment-away:${id}`,
    kind: "environment-away",
    text: `${name} can’t be reached`,
    since: unreachableSince!,
    environment: { id, name },
  }));

const resetsMissed = ({ missedResets }: Known): Entry[] =>
  missedResets.map(({ pool, expectedAt, resetsAt, since }) => ({
    id: `reset-missed:${pool.id}`,
    kind: "reset-missed",
    text: `The ${pool.name === pool["full-name"] ? `${pool.name} reset` : `reset for ${pool["full-name"]}`} did not come`,
    since,
    pool,
    "expected-at": time(expectedAt),
    "resets-at": time(resetsAt),
  }));

const limitsLeft = ({ oldLimits }: Known): Entry[] =>
  oldLimits.map(({ limit, since }) => ({
    id: `old-limit:${limit["work-type"]}`,
    kind: "old-limit",
    text: `${limit.name} is still limited ${limit.share === null ? "on some providers" : `to ${limit.share}%`}`,
    since,
    limit,
  }));

const pendingProposals = ({ pendingChangeSets = [] }: Known): Entry[] =>
  pendingChangeSets.map(({ id, rationale, since }) => ({
    id: `change-set-pending:${id}`,
    kind: "change-set-pending",
    text: rationale ? `Change set waiting: ${rationale}` : `Change set ${id} waits for review`,
    since,
    "change-set-id": id,
  }));

const blockedShares = ({ blockedSchedules = [] }: Known): Entry[] =>
  blockedSchedules.map(({ id, budgets, effectiveAt }) => ({
    id: `share-blocked:${id}`,
    kind: "share-blocked",
    text: `Scheduled shares for ${budgets.map(({ name }) => name).join(", ")} did not fit`,
    since: effectiveAt,
    budgets,
    "effective-at": time(effectiveAt),
  }));

const workTypesToReview = ({ reviewWorkTypes = [] }: Known): Entry[] =>
  reviewWorkTypes.map(({ name, since }) => ({
    id: `work-type-review:${name}`,
    kind: "work-type-review",
    text: `Review migrated work type ${name}`,
    since,
    "work-type": name,
  }));

/**
 * Since when a pool is down to its reserve, of which overrides and lenders have drawn a part: the first of its latest
 * readings that all show it, or `now` when only measured work does.
 */
export const downSinceOf = ({ reserve }: Pick<PoolNow, "reserve">, drawn: number, readings: readonly Reading[], now: Seconds): Seconds =>
  readings[readings.findLastIndex(({ used }) => used < usableOf(Math.max(0, reserve - drawn)) - NEARLY) + 1]?.at ?? now;
