import { expiryOf } from "../allowances/overrides.ts";
import { readyItems, type EventsStopped, type WaitsFor } from "../allowances/ready.ts";
import { auditLog, personActor, recordAudit } from "../audit/audit.ts";
import { Refused } from "../budgets/budgets.ts";
import { CannotApply } from "../budgets/catalog.ts";
import { Reporting, weekOf } from "../budgets/reporting.ts";
import type { Combining } from "../budgets/combining.ts";
import type { Changes } from "../changes/changes.ts";
import type { ChangeSets } from "../change-sets/change-sets.ts";
import { blockersOf } from "../decisions/blockers.ts";
import { drawnOn, type NarrowedHolder } from "../decisions/decisions.ts";
import type { Going, PoolNow, Standing, Standings } from "../decisions/standing.ts";
import type {
  Changed as Made,
  ExpectedResetRemovePayload,
  ExpectedResetSetPayload,
  FieldChanges,
  NeedAskPayload,
  OverrideGrantPayload,
  OverrideGranted,
  OverrideWithdrawPayload,
  PeopleActions,
  PoolId,
  PromotionRemovePayload,
  PromotionSetPayload,
  ReadyItemId,
  SignedCall,
  WorkspaceHoldPayload,
  WorkspaceRemovePayload,
} from "../interface/http-api.generated.ts";
import { attributions } from "../labels/attribution.ts";
import type { Announcement } from "../pools/expected-resets.ts";
import { dueResets } from "../pools/held-resets.ts";
import type { Corrections } from "../pools/limits.ts";
import type { PromotionOf } from "../pools/promotions.ts";
import { DAY, HOUR, WEEK, type Seconds } from "../pools/types.ts";
import { EXPECTED_RESET, PROMOTION, WORKSPACE_HELD, WORKSPACE_REMOVED, type Person, type Store } from "../store/store.ts";
import { OVERRIDE_CEILING } from "../time-reservations/ceiling.ts";
import { idsOfNeed, medianPercentPerRequest } from "../turns/need.ts";
import { canPressQuestion, heldRunForView, mayGrantHeldRun } from "../turns/question.ts";
import type { ContinuedThread, HeldThread } from "../turns/turns.ts";
import type { Question } from "../turns/types.ts";
import { budgetsPage, type HeldResets } from "./budgets-page.ts";
import { choices, oldLimitsOf } from "./choices.ts";
import { environmentsPage, type KnownWorkspace } from "./environments.ts";
import { heldCounts, heldViews } from "./held.ts";
import { downSinceOf, notificationList } from "./notifications.ts";
import { openBudget } from "./open-budget.ts";
import {
  isHeldAutomation,
  needOfThread,
  overrideView,
  poolRefOf,
  presentOverrides,
  presentWaitRunOf,
  providerForInstance,
  questionOf,
  threadView,
  turnCheckView,
  waitRunOf,
} from "./overrides.ts";
import { inParts, list } from "./parts.ts";
import { readyViews } from "./ready.ts";
import type { Actions } from "./server.ts";
import { threadList } from "./threads.ts";
import { time } from "./words.ts";

export interface Parts {
  readonly store: Store;
  readonly changes: Changes;
  readonly changeSets: ChangeSets;
  readonly combining: Combining;
  readonly standings: Standings;
  readonly drawn: () => { readonly now: Seconds; readonly corrections: Corrections };
  readonly front: () => Front;
  /** Whether what Xolotl says is known as it is now. */
  readonly isPresent: () => boolean;
}

/** What is known where the servers are followed and turns are decided. */
export interface Front {
  readonly workspaces: readonly KnownWorkspace[];
  /** The threads that are held, in the order in which they go on. */
  readonly held: readonly HeldThread[];
  /** The threads that have a run in progress. */
  readonly running: readonly { readonly workspace: string; readonly thread: string }[];
  /** Threads currently running a turn that Broam's own continuation IDs began after a hold. */
  readonly continued?: readonly ContinuedThread[];
  /** Authoritative per-thread question rows from `TurnStore`. */
  readonly questions?: readonly Question[];
  /** Waits whose dispatch is currently on its way (`state === "sent"`). */
  readonly sentWaits?: readonly { readonly workspace: string; readonly thread: string; readonly run: string }[];
  /** The runs that hold a narrowed budget's one place. */
  readonly narrowedHolders?: readonly NarrowedHolder[];
  /** What each item of ready work waits for that is not launched. */
  readonly waitsFor?: ReadonlyMap<ReadyItemId, WaitsFor>;
  /** That no event goes out. */
  readonly eventsStopped?: EventsStopped | null;
  /** What loans depend on, and what ready work was given. */
  readonly going: Going;
}

const by = ({ caller: { user } }: SignedCall): Person => ({ issuer: user.issuer, subject: user.subject, name: user.name });

/** Wraps `CannotApply` into `Refused("cannot-apply")` with structured problems for People actions. */
function wrapCannotApply<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof CannotApply) {
      throw new Refused("cannot-apply", error.message, { problems: error.problems.map((text) => ({ operation: null, text })) });
    }
    throw error;
  }
}

async function wrapCannotApplyAsync<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CannotApply) {
      throw new Refused("cannot-apply", error.message, { problems: error.problems.map((text) => ({ operation: null, text })) });
    }
    throw error;
  }
}

/** What a person can read and change, by the 0.3 action name. */
export function peopleActions({ store, changes, changeSets, combining, standings, drawn, front, isPresent }: Parts): Actions {
  const current = (): Standing => ({ ...standings.now, claims: front().going.claims });
  const heldKeys = (): ReadonlySet<string> => new Set(front().held.map(({ after }) => `${after.workspace}\n${after.thread}`));

  const weekly = (id: PoolId): PoolNow => {
    const found = standings.now.pools.get(id);
    if (found?.kind !== "weekly") throw new Refused("not-found", `There is no weekly limit ${id}.`);
    return found;
  };
  const promotionPools = (ids: readonly PoolId[]): PoolNow[] => {
    const pools = ids.map(weekly);
    if (new Set(pools.map((pool) => pool.limit.provider)).size !== 1) throw new Refused("invalid-call", "Choose limits of one provider.");
    return pools;
  };
  const resetsNow = (standing: Standing, at: Seconds): HeldResets => dueResets(store.heldResets(), standing.pools.values(), at);

  /** Makes a direct operational change with idempotency, 10-minute undo, audit_event, and division_revision bump. */
  const makeDirect = (
    id: string,
    action: string,
    call: SignedCall,
    summary: string,
    auditChanges: FieldChanges,
    work: Parameters<Changes["make"]>[3],
    bumpDivision = false,
  ): Made => {
    const person = by(call);
    const answer = changes.make(id, action, person, () => {
      const made = work();
      if (bumpDivision) store.bumpDivisionRevision();
      recordAudit(store.books, { at: drawn().now, actor: personActor(person), origin: "operator", summary, changes: auditChanges });
      return made;
    });
    standings.refresh();
    return { "undo-until": (answer["undo-until"] ?? null) as string | null, "division-revision": store.divisionRevision() };
  };

  const checkContext = (call: SignedCall) => ({
    caller: store.callerKey(by(call)),
    store,
    standing: current(),
    ...drawn(),
    front: front(),
  });

  return {
    budgets: (_payload, call) => {
      const { now: at, corrections } = drawn();
      const standing = current();
      const f = front();
      const byAttr = attributions(store);
      const person = by(call);
      const pending = store.books.changeSets("pending").filter((cs) => cs.origin === "agent" || (cs.author.kind === "person" && cs.author.issuer === person.issuer && cs.author.subject === person.subject));
      return budgetsPage({
        store,
        now: at,
        caller: store.callerKey(person),
        standing,
        corrections,
        heldByBudget: heldCounts(f.held, byAttr),
        xolotlSilentSince: store.state("xolotl-silent-since"),
        eventsStopped: f.eventsStopped ?? null,
        environments: f.workspaces.length,
        heldResets: resetsNow(standing, at).map((one) => (isPresent() ? one : { ...one, due: null })),
        ready: readyViews(store, readyItems(store), f.going.releases ?? [], standing, at, f.waitsFor, f.workspaces),
        pendingChangeSets: pending.length,
      });
    },

    budget: ({ budget, after }) => {
      const { now: at } = drawn();
      const standing = current();
      const f = front();
      const byAttr = attributions(store);
      const paidByOverride = store.books.paidBy("override");
      const allOverrides = presentOverrides(store.overrides(), standing, byAttr, store.threads(), paidByOverride, at, store.removals());
      return openBudget(
        {
          store,
          now: at,
          held: heldViews(f.held, standing, byAttr, ({ seen }) => needOfThread(store, standing, f, seen.workspace, seen.id).need, budget),
          overrides: allOverrides.filter((o) => o.budget.id === budget),
        },
        budget,
        after,
      );
    },

    choices: ({ after }) => choices({ store, standing: current(), now: drawn().now }, after),

    threads: ({ filter, after }, call) =>
      threadList({
        store,
        filter: filter ?? {},
        heldKeys: heldKeys(),
        now: drawn().now,
        caller: store.callerKey(by(call)),
        ...(after === undefined ? {} : { after }),
      }),

    thread: ({ thread }, call) => {
      const found = threadView(checkContext(call), thread);
      if (found === null) throw new Refused("not-found", "Broam does not know this thread yet.");
      return found;
    },

    "turn.check": (payload, call) => turnCheckView(checkContext(call), payload),

    "change-sets": ({ status = "pending", after }, call) => changeSets.list(status, by(call), store.callerKey(by(call)), after),

    "change-set.preview": (payload) => wrapCannotApply(() => changeSets.preview(payload)),

    "change-set.save": (payload, call) =>
      changes.make(payload["change-id"], "change-set.save", by(call), () => ({
        answer: wrapCannotApply(() => changeSets.saveDraft(by(call), payload)) as unknown as Record<string, unknown>,
      })) as unknown as PeopleActions["change-set.save"]["result"],

    "change-set.tweak": (payload, call) =>
      changes.make(payload["change-id"], "change-set.tweak", by(call), () => ({
        answer: wrapCannotApply(() => changeSets.tweak(by(call), payload)) as unknown as Record<string, unknown>,
      })) as unknown as PeopleActions["change-set.tweak"]["result"],

    "change-set.apply": async (payload, call) => {
      const person = by(call);
      const result = await wrapCannotApplyAsync(() => changeSets.apply(person, payload));
      standings.refresh();
      return result;
    },

    "change-set.dismiss": (payload, call) =>
      changes.make(payload["change-id"], "change-set.dismiss", by(call), () => ({
        answer: changeSets.dismiss(by(call), payload) as unknown as Record<string, unknown>,
      })) as unknown as PeopleActions["change-set.dismiss"]["result"],

    "change-set.withdraw": (payload, call) =>
      changes.make(payload["change-id"], "change-set.withdraw", by(call), () => ({
        answer: changeSets.withdrawDraft(by(call), payload) as unknown as Record<string, unknown>,
      })) as unknown as PeopleActions["change-set.withdraw"]["result"],

    notifications: (_payload, call, address) => {
      const { now: at } = drawn();
      const standing = current();
      const pendingCs = store.books.changeSets("pending").filter((cs) => cs.origin === "agent");
      const blocked = [...Map.groupBy(store.books.scheduled().filter((s) => s.status === "blocked"), (s) => `${s.changeSet}:${s.at}`).entries()].map(
        ([id, entries]) => ({
          id,
          effectiveAt: entries[0]!.at,
          budgets: entries.map((e) => ({ id: e.budget, name: store.books.budget(e.budget)?.name ?? e.budget })),
        }),
      );
      const reviewWt = store.books.workTypes().filter((w) => w.reviewNeeded).map((w) => ({ name: w.name, since: at }));
      return notificationList({
        now: at,
        caller: store.callerKey(by(call)),
        xolotlSilentSince: store.state("xolotl-silent-since"),
        address,
        heldResets: resetsNow(standing, at),
        downSince: ({ pool: id }) => {
          const pool = standing.pools.get(id)!;
          return downSinceOf(pool, standing.measured.pools.find((one) => one.id === id)!.noted.drawn, store.readingsOf(pool.limit, pool.beganAt ?? 0), standing.at);
        },
        workspaces: front().workspaces,
        missedResets: [...store.expectedResets()].flatMap(([id, { account, expectedAt, missedAt }]) => {
          const pool = standing.pools.get(id);
          return missedAt === null || pool?.limit.account !== account || pool.resetsAt === null ? [] : [{ pool: poolRefOf(pool.limit), expectedAt, resetsAt: pool.resetsAt, since: missedAt }];
        }),
        oldLimits: oldLimitsOf(standing.division.caps).map((limit) => ({ limit, since: store.state("old-limits-since") ?? at })),
        pendingChangeSets: pendingCs.map((cs) => ({ id: cs.id, rationale: cs.rationale, since: cs.createdAt })),
        blockedSchedules: blocked,
        reviewWorkTypes: reviewWt,
      });
    },

    report: ({ from, to, after }, call) => {
      const { now: at } = drawn();
      const fromSec = from === undefined ? weekOf(at) - 5 * WEEK : Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
      const toSec = to === undefined ? Math.floor(at / DAY) * DAY + DAY : Math.floor(Date.parse(`${to}T00:00:00Z`) / 1000);
      const full = new Reporting(store, combining.capacities).report({ from: fromSec, to: toSec, now: at });
      const beside = { at: full.at, from: full.from, to: full.to, ongoing: full.ongoing, epics: full.epics, leakage: full.leakage, "old-weeks": full["old-weeks"] };
      const paged = inParts({ weeks: list(full.weeks, (w) => w["week-start"]) }, after, beside);
      void call;
      return { ...full, weeks: paged.weeks, next: paged.next };
    },

    audit: (payload, call) => auditLog(store, payload, { caller: store.callerKey(by(call)), now: drawn().now }),

    environments: ({ after }, call, address) => {
      const standing = current();
      return environmentsPage(
        {
          store,
          now: drawn().now,
          caller: store.callerKey(by(call)),
          xolotlSilentSince: store.state("xolotl-silent-since"),
          address,
          unread: standing.measured.unread,
          workspaces: front().workspaces,
        },
        after,
      );
    },

    "override.grant": (payload, call) => {
      const answer = changes.make(payload["change-id"], "override.grant", by(call), () => ({
        answer: grantOverride(payload, by(call)).answer as unknown as Record<string, unknown>,
      }));
      standings.refresh();
      return answer as unknown as OverrideGranted;
    },

    "override.withdraw": (payload, call) => {
      const person = by(call);
      const answer = changes.make(payload["change-id"], "override.withdraw", person, () => withdrawOverride(payload, person));
      standings.refresh();
      return { "undo-until": (answer["undo-until"] ?? null) as string | null, "division-revision": store.divisionRevision() };
    },

    "need.ask": (payload, call) => {
      const answer = changes.make(payload["change-id"], "need.ask", by(call), () => askNeed(payload, by(call)));
      standings.refresh();
      return { "undo-until": (answer["undo-until"] ?? null) as string | null, "division-revision": store.divisionRevision() };
    },

    "expected-reset.set": (payload, call) => setExpectedResets(payload, call),
    "expected-reset.remove": (payload, call) => removeExpectedResets(payload, call),
    "promotion.set": (payload, call) => setPromotion(payload, call),
    "promotion.remove": (payload, call) => removePromotion(payload, call),
    "workspace.hold": (payload, call) => holdWorkspace(payload, call),
    "workspace.remove": (payload, call) => removeWorkspace(payload, call),

    "change.undo": ({ "change-id": id, undo }, call) => {
      const person = by(call);
      const answer = changes.undo(id, undo, person);
      if (answer.revises) store.bumpDivisionRevision();
      recordAudit(store.books, {
        at: drawn().now,
        actor: personActor(person),
        origin: "operator",
        summary: `Undid change ${undo}`,
        changes: [{ target: { kind: "change-set", id: undo, name: undo }, field: "undone", before: false, after: true }],
      });
      standings.refresh();
      return { "undo-until": (answer["undo-until"] ?? null) as string | null, "division-revision": store.divisionRevision() };
    },
  };

  function setExpectedResets({ "change-id": id, resets }: ExpectedResetSetPayload, call: SignedCall): Made {
    const person = by(call);
    const { now: at } = drawn();
    const auditChanges: FieldChanges[number][] = resets.map(({ pool, at: when }) => ({
      target: { kind: "expected-reset", id: pool, name: pool },
      field: "at",
      before: store.expectedResets().get(pool)?.expectedAt ? time(store.expectedResets().get(pool)!.expectedAt) : null,
      after: when,
    }));
    return makeDirect(id, "expected-reset.set", call, `Updated expected reset for ${resets.map((r) => r.pool).join(", ")}`, auditChanges, () => {
      const entries = store.expectedResets();
      const settings = new Map<string, Announcement | null>();
      let undoBefore = Infinity;
      for (const { pool, at: targetAt } of resets) {
        const key = EXPECTED_RESET(pool);
        if (settings.has(key)) throw new Refused("invalid-call", "Name each limit only once.");
        const { limit, beganAt, resetsAt } = weekly(pool);
        const before = entries.get(pool);
        if (before !== undefined) undoBefore = Math.min(undoBefore, before.expectedAt);
        if (targetAt === null) {
          if (before === undefined) throw new Refused("not-found", "No reset was entered for this limit.");
          settings.set(key, null);
        } else {
          const expectedAt = Math.floor(Date.parse(targetAt) / 1000);
          if (beganAt === null || resetsAt === null || !(at < expectedAt && expectedAt < resetsAt)) {
            throw new Refused("time-not-possible", "Choose a time after now and before the end of a week that has begun.");
          }
          settings.set(key, { account: limit.account, week: beganAt, expectedAt, by: person.name ?? person.subject, missedAt: null });
        }
      }
      return { settings, undoBefore };
    });
  }

  function removeExpectedResets({ "change-id": id, pools }: ExpectedResetRemovePayload, call: SignedCall): Made {
    const entries = store.expectedResets();
    const auditChanges: FieldChanges[number][] = pools.map((pool) => ({
      target: { kind: "expected-reset", id: pool, name: pool },
      field: "at",
      before: entries.get(pool)?.expectedAt ? time(entries.get(pool)!.expectedAt) : null,
      after: null,
    }));
    return makeDirect(id, "expected-reset.remove", call, `Removed expected reset for ${pools.join(", ")}`, auditChanges, () => {
      const currentEntries = store.expectedResets();
      const settings = new Map<string, null>();
      let undoBefore = Infinity;
      for (const pool of pools) {
        weekly(pool);
        const before = currentEntries.get(pool);
        if (before !== undefined) {
          undoBefore = Math.min(undoBefore, before.expectedAt);
          settings.set(EXPECTED_RESET(pool), null);
        }
      }
      if (settings.size === 0) throw new Refused("not-found", "No reset was entered for these limits.");
      return { settings, undoBefore };
    });
  }

  function setPromotion({ "change-id": id, pools, promotion: { factor, until: end } }: PromotionSetPayload, call: SignedCall): Made {
    const auditChanges: FieldChanges[number][] = pools.map((pool) => ({
      target: { kind: "promotion", id: pool, name: pool },
      field: "factor",
      before: standings.now.pools.get(pool)?.promotion?.factor ?? null,
      after: factor,
    }));
    return makeDirect(id, "promotion.set", call, `Set ${factor}x promotion on ${pools.join(", ")}`, auditChanges, () => {
      const until = Math.floor(Date.parse(end) / 1000);
      if (until <= drawn().now) throw new Refused("invalid-call", "The promotion has to end later than now.");
      return { settings: new Map(promotionPools(pools).map((pool) => [PROMOTION(pool.id), { factor, until, account: pool.limit.account } satisfies PromotionOf])) };
    });
  }

  function removePromotion({ "change-id": id, pools }: PromotionRemovePayload, call: SignedCall): Made {
    const auditChanges: FieldChanges[number][] = pools.map((pool) => ({
      target: { kind: "promotion", id: pool, name: pool },
      field: "factor",
      before: standings.now.pools.get(pool)?.promotion?.factor ?? null,
      after: null,
    }));
    return makeDirect(id, "promotion.remove", call, `Removed promotion on ${pools.join(", ")}`, auditChanges, () => {
      const active = promotionPools(pools).filter((pool) => pool.promotion !== null);
      if (!active.length) throw new Refused("not-found", "These limits have no promotion any more.");
      return { settings: new Map(active.map((pool) => [PROMOTION(pool.id), null])) };
    });
  }

  function holdWorkspace({ "change-id": id, workspace, held }: WorkspaceHoldPayload, call: SignedCall): Made {
    const existing = store.workspaces().find((w) => w.id === workspace);
    return makeDirect(
      id,
      "workspace.hold",
      call,
      `${held ? "Held" : "Measured-only"} workspace ${existing?.name ?? workspace}`,
      [{ target: { kind: "workspace", id: workspace, name: existing?.name ?? workspace }, field: "held", before: existing?.held ?? null, after: held }],
      () => {
        if (!store.isJoined(workspace)) throw new Refused("not-found", "This environment has not joined Broam.");
        return { settings: new Map([[WORKSPACE_HELD(workspace), held]]) };
      },
    );
  }

  function removeWorkspace({ "change-id": id, workspace }: WorkspaceRemovePayload, call: SignedCall): Made {
    const existing = store.workspaces().find((w) => w.id === workspace);
    return makeDirect(
      id,
      "workspace.remove",
      call,
      `Removed workspace ${existing?.name ?? workspace}`,
      [{ target: { kind: "workspace", id: workspace, name: existing?.name ?? workspace }, field: "joined", before: true, after: false }],
      () => {
        const found = store.workspaces().find(({ id: of }) => of === workspace);
        if (found === undefined) throw new Refused("not-found", "This environment has not joined Broam.");
        const settings = new Map<string, unknown>();
        settings.set(WORKSPACE_REMOVED(workspace), { at: drawn().now, clients: found.clients });
        settings.set(WORKSPACE_HELD(workspace), null);
        return { settings };
      },
    );
  }

  function grantOverride(
    {
      "change-id": changeId,
      thread: { workspace, thread },
      "provider-instance": instance,
      model,
      amount,
      "no-limit-hours": noLimitHours,
      "confirm-reservation-override": confirmReservation = false,
      "held-run": expectedHeldRun,
    }: OverrideGrantPayload,
    person: Person,
  ): { readonly answer: OverrideGranted } {
    const { now: at, corrections } = drawn();
    const standing = current();
    const byAttr = attributions(store);
    const removals = store.removals();
    const existing = store.overrides().find((o) => o.changeId === changeId) ?? null;
    if (existing !== null) {
      const known = store.thread(existing.workspace, existing.thread);
      const byKey = new Map(known === undefined ? [] : [[`${existing.workspace}\n${existing.thread}`, known]]);
      return {
        answer: {
          "undo-until": null,
          override: overrideView(existing, standing, byAttr, byKey, store.books.paidBy("override"), at, removals),
        },
      };
    }
    const joined = store.workspaces();
    if (!joined.some(({ id }) => id === workspace)) throw new Refused("not-found", "This environment has not joined Broam.");
    const f = front();
    const workspaceInfo = f.workspaces.find(({ id }) => id === workspace);
    const provider = providerForInstance(workspaceInfo, instance);
    const heldWorkspaces = new Set(joined.filter((one) => one.held).map(({ id }) => id));
    const held = f.held.find(({ after }) => after.workspace === workspace && after.thread === thread);
    const decision = blockersOf(
      { standing: { ...standing, narrowedHolders: f.narrowedHolders ?? [] }, now: at, held: heldWorkspaces, place: (ws, id) => store.thread(ws, id), by: byAttr, corrections },
      { workspace, thread, provider, model, ...(held === undefined ? {} : { start: { isAutomation: isHeldAutomation(held) } }) },
    );

    if (expectedHeldRun != null) {
      const isHeldActive = held !== undefined && (decision.reasons.length > 0 || decision.overrides.length > 0);
      if (!mayGrantHeldRun(store.latestNeed(workspace, thread), questionOf(f, workspace, thread), presentWaitRunOf(f, workspace, thread, held), isHeldActive, expectedHeldRun, store.removals())) {
        throw new Refused("not-held", "The thread changed since you saw it.");
      }
    }
    if (decision.crosses !== undefined && !confirmReservation) {
      throw new Refused("reservation-not-confirmed", "This override would use what a time reservation keeps for another budget. Confirm it and send again.");
    }
    const drawnPools = provider === null ? [] : drawnOn(standing, provider, model, corrections).filter(({ kind, resetsAt }) => kind !== "other" && resetsAt !== null);
    if (drawnPools.some(({ used }) => used !== null && used >= OVERRIDE_CEILING)) {
      throw new Refused("provider-limit", "The provider's own limit is reached, and no override passes that.");
    }
    const weeklyPools = drawnPools.filter(({ kind }) => kind === "weekly");
    if (weeklyPools.length === 0) throw new Refused("no-weekly-pool", "This model draws on no weekly pool, so there is nothing to override.");

    let usd: number | null;
    let storedAmount: number | "no-limit";
    if (amount === "no-limit") {
      usd = null;
      storedAmount = "no-limit";
    } else if ("usd" in amount && amount.usd !== undefined) {
      usd = amount.usd;
      storedAmount = standing.combined.capacity !== null && standing.combined.capacity > 0 ? (amount.usd / standing.combined.capacity) * 100 : amount.usd;
    } else {
      const pct = amount["capacity-pct"]!;
      if (standing.combined.capacity === null) throw new Refused("invalid-call", "Combined capacity is not known yet, so send a dollar amount or no-limit.");
      usd = (pct / 100) * standing.combined.capacity;
      storedAmount = pct;
    }
    const expiresAt = amount === "no-limit" && noLimitHours !== undefined ? at + noLimitHours * HOUR : expiryOf(storedAmount, at);

    const stored = store.addOverride({
      changeId,
      workspace,
      thread,
      provider: provider!,
      model,
      amount: storedAmount,
      at,
      by: person,
      usd,
      expiresAt,
      confirmsReservations: confirmReservation,
      pools: weeklyPools.map(({ limit, beganAt, resetsAt }) => ({ provider: limit.provider, account: limit.account, window: limit.window, periodStart: beganAt!, until: resetsAt! })),
    });
    recordAudit(store.books, {
      at,
      actor: personActor(person),
      origin: "operator",
      summary: `Granted override ${stored.id} to thread ${thread}`,
      changes: [{ target: { kind: "override", id: stored.id, name: stored.id }, field: "amount-usd", before: null, after: usd }],
    });
    const known = store.thread(workspace, thread);
    const byKey = new Map(known === undefined ? [] : [[`${workspace}\n${thread}`, known]]);
    return {
      answer: {
        "undo-until": null,
        override: overrideView(stored, standing, byAttr, byKey, store.books.paidBy("override"), at),
      },
    };
  }

  function withdrawOverride({ override: id }: OverrideWithdrawPayload, person: Person): Record<string, never> {
    const stored = store.override(id);
    if (stored === null) throw new Refused("not-found", "Broam knows no such override.");
    const standing = current();
    const { now: at } = drawn();
    const known = store.thread(stored.workspace, stored.thread);
    const byKey = new Map(known === undefined ? [] : [[`${stored.workspace}\n${stored.thread}`, known]]);
    if (overrideView(stored, standing, attributions(store), byKey, store.books.paidBy("override"), at, store.removals()).state !== "open") {
      throw new Refused("not-found", "This override is no longer open.");
    }
    store.withdrawOverride(id, at);
    recordAudit(store.books, {
      at,
      actor: personActor(person),
      origin: "operator",
      summary: `Withdrew override ${id}`,
      changes: [{ target: { kind: "override", id, name: id }, field: "state", before: "open", after: "withdrawn" }],
    });
    return {};
  }

  function askNeed(payload: NeedAskPayload, person: Person): Record<string, never> {
    const { "change-id": changeId, thread: { workspace, thread }, "provider-instance": instance, model } = payload;
    const draftMessageId = payload["message-id"] ?? undefined;
    const expectedHeldRun = payload["held-run"] ?? undefined;
    const joined = store.workspaces();
    const workspaceRecord = joined.find(({ id }) => id === workspace);
    if (workspaceRecord === undefined) throw new Refused("not-found", "This environment has not joined Broam.");
    if (!workspaceRecord.held) throw new Refused("not-held", "This environment is measured only.");

    const workspaceInfo = front().workspaces.find(({ id }) => id === workspace);
    const provider = providerForInstance(workspaceInfo, instance);
    if (provider === null) throw new Refused("not-found", "Broam does not know this provider.");

    const { now: at, corrections } = drawn();
    const standing = current();
    const heldWorkspaces = new Set(joined.filter((one) => one.held).map(({ id }) => id));
    const decision = blockersOf(
      { standing, now: at, held: heldWorkspaces, place: (ws, id) => store.thread(ws, id), by: attributions(store), corrections },
      { workspace, thread, provider, model },
    );
    if (decision.reasons.length === 0) throw new Refused("not-held", "Nothing blocks this thread right now.");
    if (decision.reasons.some(({ kind }) => kind === "provider-limit")) throw new Refused("provider-limit", "The provider's own limit is reached, so the agent cannot be asked.");

    const weeklyPools = drawnOn(standing, provider, model, corrections).filter(({ kind, resetsAt }) => kind === "weekly" && resetsAt !== null);
    if (weeklyPools.length === 0) throw new Refused("no-weekly-pool", "This model draws on no weekly pool, so an override cannot help.");

    const measuredByPool = new Map(standing.measured.pools.map((pool) => [pool.id, pool]));
    const hasPrice = weeklyPools.some(({ id }) => {
      const pool = measuredByPool.get(id);
      return pool !== undefined && medianPercentPerRequest(pool, (charge) => standing.workOf(charge), workspace, thread, store.threadRequests(workspace, thread, pool.limit.provider, pool.limit.account)) !== null;
    });
    if (!hasPrice) throw new Refused("no-price", "The thread has no requests yet, so an answer could not be turned into an amount.");

    const f = front();
    const held = f.held.find(({ after }) => after.workspace === workspace && after.thread === thread);
    const qRow = questionOf(f, workspace, thread);
    const removals = store.removals();
    const latestPress = store.latestNeed(workspace, thread);
    if (!canPressQuestion(latestPress, qRow, removals)) {
      throw new Refused("not-held", "Broam is already asking or has an answer for this thread.");
    }
    const goneUpTo = Math.max(qRow?.state === "gone" ? qRow.number : 0, latestPress?.heldRun === null ? latestPress.number : 0);
    if (draftMessageId === undefined) {
      if (store.thread(workspace, thread) === undefined) throw new Refused("not-found", "Broam does not know this thread yet.");
      if (held === undefined) throw new Refused("not-held", "The thread is not held.");
      if (heldRunForView(latestPress, qRow, waitRunOf(held), true, removals) !== expectedHeldRun) {
        throw new Refused("not-held", "The thread changed since you saw it.");
      }
      const targetRun = held.hold.run;
      const messageId = idsOfNeed(changeId, targetRun).message;
      const added = store.addNeed({ changeId, workspace, thread, heldRun: targetRun, messageId, provider, instance, model, at, by: person }, goneUpTo);
      if (added === null) throw new Refused("not-held", "Broam is already asking or has an answer for this thread.");
      return {};
    }

    const added = store.addNeed({ changeId, workspace, thread, heldRun: null, messageId: draftMessageId, provider, instance, model, at, by: person }, goneUpTo);
    if (added === null) throw new Refused("not-held", "Broam is already asking or has an answer for this thread.");
    return {};
  }
}
