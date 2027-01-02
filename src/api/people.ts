import { randomUUID } from "node:crypto";

import { removalOf } from "../allowances/overrides.ts";
import { isDone, isSameWork, readyItems, type EventsStopped, type ReadyItem, type ReadyMark, type WaitsFor } from "../allowances/ready.ts";
import { withEditedBudget, withLending, withNewBudget, withoutLimit, withoutOne, withoutWorkspace, withShares, Refused, type Budgets, type Changed, type There } from "../budgets/budgets.ts";
import { boundsOf, budgetFor, inOrder, UNASSIGNED } from "../budgets/division.ts";
import { isUsedUp, NEARLY } from "../budgets/payments.ts";
import { tenth } from "../budgets/tenths.ts";
import type { Changes } from "../changes/changes.ts";
import { expiryOf } from "../allowances/overrides.ts";
import { followLabels } from "../budgets/from-owners.ts";
import { attributions } from "../labels/attribution.ts";
import { OVERRIDE_CEILING } from "../time-reservations/ceiling.ts";
import { blockersOf, roomOnOf } from "../decisions/blockers.ts";
import { budgetName, drawnOn, gateOf, type NarrowedHolder } from "../decisions/decisions.ts";
import type { Going, PoolNow, Standing, Standings } from "../decisions/standing.ts";
import type { BudgetAdded, BudgetId, BudgetPreviewPayload, BudgetRef, BudgetRemoved, Changed as Made, CoverChange, Effect, GateChange, Label, NeedAskPayload, PoolId, PoolRef, ReadyAdded, ReadyOrdered, ReadyItemId, Override, OverrideGrantPayload, OverrideGranted, OverrideWithdrawPayload, SignedCall, Source, ThreadLabelPayload, ThreadList, ThreadMovePayload } from "../interface/v0-2/http-api.generated.ts";
import { effectiveCover, purposeBy, sourceKey, sourceOf, type Covers, type History, type Labels } from "../labels/labels.ts";
import type { Announcement } from "../pools/expected-resets.ts";
import { dueResets } from "../pools/held-resets.ts";
import { fullNameOf, kindOf } from "../pools/limits.ts";
import type { PromotionOf } from "../pools/promotions.ts";
import { WEEK } from "../pools/types.ts";
import { EXPECTED_RESET, PROMOTION, READY, READY_ORDER, WORKSPACE_HELD, WORKSPACE_REMOVED, type Person, type Store } from "../store/store.ts";
import { idsOfNeed, medianPercentPerRequest } from "../turns/need.ts";
import { canPressQuestion, heldRunForView, mayGrantHeldRun } from "../turns/question.ts";
import type { ContinuedThread, HeldThread } from "../turns/turns.ts";
import type { Finishing } from "./finishing.ts";
import type { Question } from "../turns/types.ts";
import { divisionView, oldLimitsOf, type Drawn } from "./division.ts";
import { isHeldAutomation, needOfThread, overrideView, poolRefOf, presentOverrides, presentWaitRunOf, providerForInstance, questionOf, threadView, turnCheckView, waitRunOf } from "./overrides.ts";
import { budgetsPage, type HeldResets, type Known as KnownPage } from "./budgets-page.ts";
import { choices, typesOf, type Known as KnownChoices } from "./choices.ts";
import { environmentsPage, type KnownWorkspace } from "./environments.ts";
import { estimateViews, openEpics, plannedEpics, saidSince } from "./estimates.ts";
import { heldCounts, heldViews, type Held } from "./held.ts";
import { openBudget } from "./open-budget.ts";
import { readyViews } from "./ready.ts";
import { downSinceOf, notificationList } from "./notifications.ts";
import { lastWeekByType, report } from "./report.ts";
import type { Actions } from "./server.ts";
import { inUse } from "./use.ts";

export interface Parts {
  readonly store: Store;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly changes: Changes;
  readonly standings: Standings;
  readonly finishing: Finishing;
  readonly drawn: () => Pick<Drawn, "now" | "corrections">;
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

/** More than this is left over, by the forecast, before a new budget is offered a part of it. */
const WORTH = 2;

/** What a person can read and change, by the action. */
export function peopleActions({ store, budgets, labels, changes, standings, finishing, drawn, front, isPresent }: Parts): Actions {
  const by = ({ caller: { user } }: SignedCall): Person => ({ issuer: user.issuer, subject: user.subject, name: user.name });
  /** Where everything stands, with what runs have set aside by now. Those come between two refreshes. */
  const current = (): Standing => ({ ...standings.now, claims: front().going.claims });
  /** The held threads with what they are for now. */
  const held = (): Held[] => {
    const present = labels.present();
    return front().held.map((one) => ({ ...one, label: present(one.seen.workspace, one.seen.id) as Label }));
  };
  const drawnFrom = (standing: Standing, covers: Covers, revision: number): Drawn => ({ ...drawn(), standing, covers, revision, held: heldCounts(held(), standing) });
  const now = (): Drawn => drawnFrom(current(), budgets.now().covers, store.divisionRevision());
  const there = (): There => ({
    pools: new Map([...standings.now.pools.values()].filter(({ kind }) => kind === "weekly").map(({ id, limit }) => [id, fullNameOf(limit)])),
    sources: new Set([
      ...store.workspaces().map(({ id }) => sourceKey({ kind: "workspace", workspace: id })),
      ...store.projects().map(({ workspace, id }) => sourceKey({ kind: "project", workspace, project: id })),
      ...store.threadGroups().map(({ id }) => sourceKey({ kind: "thread-group", "thread-group": id })),
    ]),
  });
  /** The ready work in its order, without the workflows that are done. */
  const ready = (): ReadyItem[] => readyItems(store).filter(({ id }) => !isDone(front().going.releases ?? [], id));
  const weekly = (id: PoolId): PoolNow => {
    const found = standings.now.pools.get(id);
    if (found?.kind !== "weekly") throw new Refused("not-found", `There is no weekly limit ${id}.`);
    return found;
  };
  /** Check every limit before changing any of them. A promotion is for one provider. */
  const promotionPools = (ids: readonly PoolId[]): PoolNow[] => {
    const pools = ids.map(weekly);
    if (new Set(pools.map((pool) => pool.limit.provider)).size !== 1) throw new Refused("invalid-call", "Choose limits of one provider.");
    return pools;
  };
  /** Builds the committed division right after a division-revising change, using the same view function as `budgets`. */
  const afterDivision = (revises: boolean): { readonly division: ReturnType<typeof divisionView> } | undefined =>
    revises ? { division: divisionView(drawnFrom({ ...standings.work(), claims: front().going.claims }, budgets.now().covers, store.divisionRevision())) } : undefined;
  /** Makes a change with what follows from it, and has everything decided by it at once. */
  const make = <Answer extends Made>(id: string, action: string, call: SignedCall, work: Parameters<Changes["make"]>[3], expectedRevision?: number, after: Parameters<Changes["make"]>[5] = afterDivision): Answer => {
    const answer = changes.make(id, action, by(call), work, expectedRevision, after);
    standings.refresh();
    return answer as unknown as Answer;
  };

  /** Single path for adding or editing a budget, shared by `budget.preview`, `budget.add` and `budget.edit`. */
  const planBudgetChange = (wanted: BudgetPreviewPayload): {
    readonly action: "budget.add" | "budget.edit";
    readonly setsLimit: boolean;
    readonly apply: () => Changed & { readonly budget: BudgetId };
  } =>
    "name" in wanted
      ? {
          action: "budget.edit",
          setsLimit: wanted.share !== undefined,
          apply: () => ({ ...withEditedBudget(budgets.now(), wanted.budget, wanted.name, wanted.covers, there(), wanted), budget: wanted.budget }),
        }
      : {
          action: "budget.add",
          setsLimit: true,
          apply: () => withNewBudget(budgets.now(), wanted.budget, there()),
        };

  /** Makes a change that is not kept, and says what it did. So a preview can never say something else than what a save then does. */
  const preview = (action: string, setsLimit: boolean, change: () => Changed & { readonly budget?: BudgetId }): Effect =>
    store.tried(() => {
      const revision = store.divisionRevision();
      const before = current();
      const { covers: beforeCovers, division } = budgets.now();
      const beforeHistory = labels.history();
      const changed = change();
      changes.make(randomUUID(), action, { issuer: "", subject: "", name: null }, () => ({ settings: budgets.settingsFor(changed), setsLimit }), revision);
      const after = standings.work();
      const afterHistory = labels.history();
      const { opens, closes } = gatesBetween(before, after);
      const budget = changed.budget ?? null;
      const covers = action === "budget.add" || action === "budget.edit" ? coverChangesBetween(store, before, beforeCovers, beforeHistory, after, changed.covers, afterHistory) : [];
      return {
        division: divisionView(drawnFrom(after, changed.covers, revision)),
        budget,
        changes: changed.changes,
        notes: changed.notes,
        opens,
        closes,
        covers,
        offers: action === "budget.add" && budget !== null ? offersFor(after, budget, changed) : [],
        "ends-limits": oldLimitsOf(new Map([...division.caps].filter(([type]) => !changed.division.caps.has(type)))),
      };
    });
  /** What the agent of each held thread said that it needs. */
  const needOf = (state: Drawn): Parameters<typeof heldViews>[2] => {
    const measuredByPool = new Map(state.standing.measured.pools.map((pool) => [pool.id, pool]));
    const f = front();
    return ({ seen }) => {
      const provider = providerForInstance(f.workspaces.find(({ id }) => id === seen.workspace), seen.model.instance);
      const weekly = provider === null ? [] : drawnOn(state.standing, provider, seen.model.model, state.corrections).filter(({ kind }) => kind === "weekly");
      const weeklyPools = weekly.flatMap(({ id }) => measuredByPool.get(id) ?? []);
      return needOfThread(store, state.standing, f, weeklyPools, seen.workspace, seen.id).need;
    };
  };
  const resetsNow = ({ standing, now: at }: Drawn): HeldResets => dueResets(store.heldResets(), standing.pools.values(), at);
  const poolRefs = ({ pools }: Standing): PoolRef[] => [...pools.values()].map(({ limit }) => poolRefOf(limit));
  const overridesNow = (state: Drawn): Override[] => presentOverrides(store.overrides(), state.standing, labels, store.threads(), (limit) => store.paidBack(limit), store.removals());
  /** What the Budgets page shows, and what its forms offer, as they are now. */
  const pageNow = (state: Drawn, call: SignedCall): KnownPage => {
    const f = front();
    const estimates = estimateViews(state);
    return {
      ...state,
      caller: store.callerKey(by(call)),
      xolotlSilentSince: store.state("xolotl-silent-since"),
      eventsStopped: f.eventsStopped ?? null,
      environments: f.workspaces.length,
      heldResets: resetsNow(state).map((one) => (isPresent() ? one : { ...one, due: null })),
      estimates,
      ready: readyViews(readyItems(store), f.going.releases ?? [], state.standing, estimates, state.now, f.waitsFor, f.workspaces),
      readyRevision: store.readyRevision(),
    };
  };
  const choicesNow = (state: Drawn): KnownChoices => {
    const use = inUse(state.standing, store.threads());
    const lastWeek = lastWeekByType(store, state.standing.measured.pools);
    return {
      now: state.now,
      covers: state.covers,
      workspaces: front().workspaces,
      projects: store.projects(),
      threadGroups: store.threadGroups(),
      use,
      workTypes: typesOf({ workTypes: store.workTypes(), standing: state.standing }),
      lastWeekOf: (type) => lastWeek.get(type) ?? [],
      epics: openEpics(state.standing, estimateViews(state), use.owners.names()),
      workflows: store.workflows(state.now - 5 * WEEK),
    };
  };

  const checkContext = (call: SignedCall) => ({ caller: store.callerKey(by(call)), store, labels, ...now(), front: front() });

  return {
    budgets: (_payload, call) => budgetsPage(pageNow(now(), call)),
    budget: ({ budget, after }) => {
      const state = now();
      return openBudget({
        now: state.now,
        standing: state.standing,
        covers: state.covers,
        workspaces: front().workspaces,
        projects: store.projects(),
        threadGroups: store.threadGroups(),
        use: inUse(state.standing, store.threads()),
        finished: finishing.views(),
        held: heldViews(held(), state.standing, needOf(state), budget),
        overrides: overridesNow(state),
      }, budget, after);
    },
    choices: ({ after }) => choices(choicesNow(now()), after),
    environments: ({ after }, call, address) => {
      const standing = current();
      return environmentsPage({ now: drawn().now, caller: store.callerKey(by(call)), revision: store.divisionRevision(), xolotlSilentSince: store.state("xolotl-silent-since"), address, unread: standing.measured.unread, workspaces: front().workspaces, use: inUse(standing, store.threads()), pools: poolRefs(standing) }, after);
    },
    notifications: (_payload, call, address) => {
      const state = now();
      const { standing } = state;
      const estimates = store.estimates();
      return notificationList({
        now: state.now,
        caller: store.callerKey(by(call)),
        revision: state.revision,
        xolotlSilentSince: store.state("xolotl-silent-since"),
        address,
        heldResets: resetsNow(state),
        downSince: ({ pool: id }) => {
          const pool = standing.pools.get(id)!;
          return downSinceOf(pool, standing.measured.pools.find((one) => one.id === id)!.noted.drawn, store.readingsOf(pool.limit, pool.beganAt ?? 0), standing.at);
        },
        workspaces: front().workspaces,
        pools: poolRefs(standing),
        // One that came for its pool after all, or whose week is over by now, is none.
        missedResets: [...store.expectedResets()].flatMap(([id, { account, expectedAt, missedAt }]) => {
          const pool = standing.pools.get(id);
          return missedAt === null || pool?.limit.account !== account || pool.resetsAt === null ? [] : [{ pool: poolRefOf(pool.limit), expectedAt, resetsAt: pool.resetsAt, since: missedAt }];
        }),
        oldLimits: oldLimitsOf(standing.division.caps).map((limit) => ({ limit, since: store.state("old-limits-since") ?? state.now })),
        planned: plannedEpics(standing.division, standing.estimates, estimateViews(state)).map((epic) => ({ epic, since: saidSince(estimates.filter(({ of }) => of === epic.owner)) })),
      });
    },
    report: ({ by: rows, after }, call) => report({ now: drawn().now, caller: store.callerKey(by(call)), xolotlSilentSince: store.state("xolotl-silent-since"), pools: standings.now.measured.pools, corrections: drawn().corrections, store }, rows, after),
    thread: ({ thread }, call) => {
      const found = threadView(checkContext(call), thread);
      if (found === null) throw new Refused("not-found", "Broam does not know this thread yet.");
      return found;
    },
    "turn.check": (payload, call) => turnCheckView(checkContext(call), payload),
    threads: ({ threads }, call): ThreadList => {
      const { division } = standings.now;
      const isKnown = new Set(store.threads().map(({ workspace, id }) => JSON.stringify([workspace, id])));
      const present = labels.present();
      const isHeld = new Set(front().held.map(({ after }) => JSON.stringify([after.workspace, after.thread])));
      return {
        caller: store.callerKey(by(call)),
        threads: threads.filter(({ workspace, thread }) => isKnown.has(JSON.stringify([workspace, thread]))).map((thread) => {
          const label = present(thread.workspace, thread.thread);
          return { thread, budget: budgetFor(division, purposeBy(label)), "work-type": label["work-type"].value, held: isHeld.has(JSON.stringify([thread.workspace, thread.thread])) };
        }),
        budgets: inOrder(division).map((id) => ({ id, name: budgetName(division, id) })),
        "work-types": typesOf({ workTypes: store.workTypes(), standing: standings.now }),
      };
    },
    "shares.preview": ({ changes: wanted }) => preview("shares.save", wanted.some(({ share }) => share !== null), () => withShares(budgets.now(), wanted, there())),
    "shares.save": ({ "change-id": id, revision, changes: wanted }, call) => make<Made>(id, "shares.save", call, () => ({ settings: budgets.settingsFor(withShares(budgets.now(), wanted, there())), setsLimit: wanted.some(({ share }) => share !== null) }), revision),
    "budget.preview": (wanted) => {
      const plan = planBudgetChange(wanted);
      return preview(plan.action, plan.setsLimit, plan.apply);
    },
    "budget.add": ({ "change-id": id, revision, budget: wanted }, call) => {
      const plan = planBudgetChange({ budget: wanted });
      return make<BudgetAdded>(id, plan.action, call, () => {
        const changed = plan.apply();
        return { answer: { budget: changed.budget }, settings: budgets.settingsFor(changed), setsLimit: plan.setsLimit };
      }, revision);
    },
    "budget.edit": ({ "change-id": id, revision, ...wanted }, call) => {
      const plan = planBudgetChange(wanted);
      return make<Made>(id, plan.action, call, () => ({ settings: budgets.settingsFor(plan.apply()), setsLimit: plan.setsLimit }), revision);
    },
    "budget.remove": ({ "change-id": id, revision, budget }, call) =>
      make<BudgetRemoved>(id, "budget.remove", call, () => {
        const changed = withoutOne(budgets.now(), budget, drawn().now);
        return { answer: { "counts-in": { id: changed.into, name: budgetName(changed.division, changed.into) } }, settings: budgets.settingsFor(changed) };
      }, revision),
    "epic.finish": ({ "change-id": id, revision, epic }, call) => make<BudgetRemoved>(id, "epic.finish", call, () => finishing.byPerson(epic, id), revision),
    "epic.dismiss": ({ "change-id": id, finish }, call) => make<Made>(id, "epic.dismiss", call, () => finishing.dismiss(finish)),
    "lending.save": ({ "change-id": id, revision, budget, ...switches }, call) => make<Made>(id, "lending.save", call, () => ({ settings: budgets.settingsFor(withLending(budgets.now(), budget, switches)) }), revision),
    "limit.end": ({ "change-id": id, revision, "work-type": type }, call) => make<Made>(id, "limit.end", call, () => ({ settings: budgets.settingsFor(withoutLimit(budgets.now(), type)) }), revision),
    "ready.add": ({ "change-id": id, item: work, providers }, call) =>
      make<ReadyAdded>(id, "ready.add", call, () => {
        if (work.kind === "workflow" && !store.workflows().some((one) => one.workspace === work.workspace && one.workflow === work.workflow)) throw new Refused("not-found", "Broam knows no such workflow. It offers those that have asked for a start.");
        if (work.kind === "owner" && budgets.now().division.finished.has(work.owner)) throw new Refused("not-found", "This epic is finished. Undo that or give it a budget first.");
        if (ready().some((one) => isSameWork(one.work, work))) throw new Refused("ready-already", "This is in the order already.");
        const item = `ready-${id}`;
        return { answer: { item }, settings: new Map([[READY(item), { work, providers: providers === undefined ? null : [...new Set(providers)] } satisfies ReadyMark]]) };
      }),
    "ready.order": ({ "change-id": id, item, side, other }, call) =>
      make<ReadyOrdered>(id, "ready.order", call, () => {
        const order = ready().map((one) => one.id);
        const rest = order.filter((one) => one !== item);
        if (rest.length === order.length || !rest.includes(other)) throw new Refused("not-found", "One of these is not in the order any more.");
        // Somebody else can have put it there already, and further than this would.
        if (order.indexOf(item) < order.indexOf(other) === (side === "before")) return {};
        rest.splice(rest.indexOf(other) + (side === "before" ? 0 : 1), 0, item);
        return { settings: new Map([[READY_ORDER, rest]]) };
      }, undefined, () => ({ items: ready().map((one) => one.id), "ready-revision": store.readyRevision() })),
    "ready.remove": ({ "change-id": id, item }, call) =>
      make<Made>(id, "ready.remove", call, () => {
        if (!ready().some((one) => one.id === item)) throw new Refused("not-found", "This is not in the order any more.");
        return { settings: new Map([[READY(item), null]]) };
      }),
    "reset.expect": ({ "change-id": id, resets }, call) =>
      make<Made>(id, "reset.expect", call, () => {
        const person = by(call);
        const now = drawn().now;
        const entries = store.expectedResets();
        const settings = new Map<string, Announcement | null>();
        let undoBefore = Infinity;
        for (const { pool, at } of resets) {
          const key = EXPECTED_RESET(pool);
          if (settings.has(key)) throw new Refused("invalid-call", "Name each limit only once.");
          const { limit, beganAt, resetsAt } = weekly(pool);
          const before = entries.get(pool);
          if (before !== undefined) undoBefore = Math.min(undoBefore, before.expectedAt);
          if (at === null) {
            if (before === undefined) throw new Refused("not-found", "No reset was entered for this limit.");
            settings.set(key, null);
          } else {
            const expectedAt = Date.parse(at) / 1000;
            if (beganAt === null || resetsAt === null || !(now < expectedAt && expectedAt < resetsAt)) throw new Refused("time-not-possible", "Choose a time after now and before the end of a week that has begun.");
            settings.set(key, { account: limit.account, week: beganAt, expectedAt, by: person.name ?? person.subject, missedAt: null });
          }
        }
        return { settings, undoBefore };
      }),
    "promotion.save": ({ "change-id": id, pools, promotion: { factor, until: end } }, call) =>
      make<Made>(id, "promotion.save", call, () => {
        const until = Math.floor(Date.parse(end) / 1000);
        if (until <= drawn().now) throw new Refused("invalid-call", "The promotion has to end later than now.");
        return { settings: new Map(promotionPools(pools).map((pool) => [PROMOTION(pool.id), { factor, until, account: pool.limit.account } satisfies PromotionOf])) };
      }),
    "promotion.remove": ({ "change-id": id, pools }, call) =>
      make<Made>(id, "promotion.remove", call, () => {
        const active = promotionPools(pools).filter((pool) => pool.promotion !== null);
        if (!active.length) throw new Refused("not-found", "These limits have no promotion any more.");
        return { settings: new Map(active.map((pool) => [PROMOTION(pool.id), null])) };
      }),
    "label.preview": ({ thread: { workspace, thread }, ...parts }) => {
      if (!store.isJoined(workspace)) throw new Refused("not-found", "This environment has not joined Broam.");
      // As in a save, so that it cannot say something else than what the save then does.
      const label = store.tried(() => {
        labels.say(workspace, thread, parts, { issuer: "", subject: "", name: null });
        return labels.labelOf(workspace, thread);
      });
      const { division } = standings.now;
      const id = budgetFor(division, purposeBy(label));
      return { label, budget: { id, name: budgetName(division, id) } };
    },
    "thread.label": (payload, call) => make<Made>(payload["change-id"], "thread.label", call, () => label(payload, by(call))),
    "override.grant": (payload, call) => make<OverrideGranted>(payload["change-id"], "override.grant", call, () => grantOverride(payload, by(call))),
    "override.withdraw": (payload, call) => make<Made>(payload["change-id"], "override.withdraw", call, () => withdrawOverride(payload)),
    "workspace.hold": ({ "change-id": id, revision, workspace, held }, call) =>
      make<Made>(id, "workspace.hold", call, () => {
        if (!store.isJoined(workspace)) throw new Refused("not-found", "This environment has not joined Broam.");
        return { settings: new Map([[WORKSPACE_HELD(workspace), held]]) };
      }, revision),
    "workspace.remove": ({ "change-id": id, revision, workspace }, call) =>
      make<Made>(id, "workspace.remove", call, () => {
        const found = store.workspaces().find(({ id: of }) => of === workspace);
        if (found === undefined) throw new Refused("not-found", "This environment has not joined Broam.");
        const settings = budgets.settingsFor(withoutWorkspace(budgets.now(), workspace));
        settings.set(WORKSPACE_REMOVED(workspace), { at: drawn().now, clients: found.clients });
        settings.set(WORKSPACE_HELD(workspace), null);
        return { settings };
      }, revision),
    "need.ask": (payload, call) => make<Made>(payload["change-id"], "need.ask", call, () => askNeed(payload, by(call))),
    "thread.move": (payload, call) => make<Made>(payload["change-id"], "thread.move", call, () => moveThread(payload, by(call))),
    "change.undo": ({ "change-id": id, undo }, call) => {
      const answer = changes.undo(id, undo, by(call), afterDivision);
      standings.refresh();
      return answer as unknown as Made;
    },
  };

  function grantOverride({ "change-id": changeId, thread: { workspace, thread }, "provider-instance": instance, model, amount, "held-run": expectedHeldRun }: OverrideGrantPayload, person: Person): { readonly answer: { readonly override: OverrideGranted["override"] } } {
    const joined = store.workspaces();
    if (!joined.some(({ id }) => id === workspace)) throw new Refused("not-found", "This environment has not joined Broam.");
    const { standing, corrections, now: at } = now();
    const f = front();
    const workspaceInfo = f.workspaces.find(({ id }) => id === workspace);
    const provider = providerForInstance(workspaceInfo, instance);
    if (expectedHeldRun != null) {
      const held = f.held.find(({ after }) => after.workspace === workspace && after.thread === thread);
      const heldWorkspaces = new Set(joined.filter((one) => one.held).map(({ id }) => id));
      const decision = blockersOf(
        { standing: { ...standing, narrowedHolders: f.narrowedHolders ?? [] }, now: at, held: heldWorkspaces, place: (ws, id) => store.thread(ws, id), by: attributions(store), corrections },
        { workspace, thread, provider, model, start: { isAutomation: isHeldAutomation(held) } },
      );
      const isHeldActive = held !== undefined && (decision.reasons.length > 0 || decision.overrides.length > 0);
      if (!mayGrantHeldRun(store.latestNeed(workspace, thread), questionOf(f, workspace, thread), presentWaitRunOf(f, workspace, thread, held), isHeldActive, expectedHeldRun, store.removals())) {
        throw new Refused("not-held", "The thread changed since you saw it.");
      }
    }
    const drawnPools = provider === null ? [] : drawnOn(standing, provider, model, corrections).filter(({ kind, resetsAt }) => kind !== "other" && resetsAt !== null);
    if (drawnPools.some(({ used }) => used !== null && used >= OVERRIDE_CEILING)) throw new Refused("provider-limit", "The provider's own limit is reached, and no override passes that.");
    const weekly = drawnPools.filter(({ kind }) => kind === "weekly");
    if (weekly.length === 0) throw new Refused("no-weekly-pool", "This model draws on no weekly pool, so there is nothing to override.");
    const stored = store.addOverride({
      changeId,
      workspace,
      thread,
      provider: provider!,
      model,
      amount,
      at,
      by: person,
      usd: amount === "no-limit" || standing.combined.capacity === null ? null : (amount / 100) * standing.combined.capacity,
      expiresAt: expiryOf(amount, at),
      // The routes of 0.2 know no time reservations, so nobody can have confirmed one there.
      confirmsReservations: false,
      pools: weekly.map(({ limit, beganAt, resetsAt }) => ({ provider: limit.provider, account: limit.account, window: limit.window, periodStart: beganAt!, until: resetsAt! })),
    });
    const known = store.thread(workspace, thread);
    const byKey = new Map(known === undefined ? [] : [[`${workspace}\n${thread}`, known]]);
    return { answer: { override: overrideView(stored, standing, labels, byKey, (limit) => store.paidBack(limit), store.removals()) } };
  }

  function withdrawOverride({ override: id }: OverrideWithdrawPayload): Record<string, never> {
    const stored = store.override(id);
    if (stored === null) throw new Refused("not-found", "Broam knows no such override.");
    const standing = current();
    const known = store.thread(stored.workspace, stored.thread);
    const byKey = new Map(known === undefined ? [] : [[`${stored.workspace}\n${stored.thread}`, known]]);
    if (overrideView(stored, standing, labels, byKey, (limit) => store.paidBack(limit), store.removals()).state !== "open") throw new Refused("not-found", "This override is no longer open.");
    store.withdrawOverride(id, drawn().now);
    return {};
  }

  function moveThread({ "change-id": changeId, thread: { workspace, thread }, "provider-instance": instance, model, "held-run": expectedHeldRun }: ThreadMovePayload, person: Person): Record<string, never> {
    const joined = store.workspaces();
    const workspaceRecord = joined.find(({ id }) => id === workspace);
    if (workspaceRecord === undefined) throw new Refused("not-found", "This environment has not joined Broam.");
    if (!workspaceRecord.held) throw new Refused("not-held", "This environment is measured only.");
    const known = store.thread(workspace, thread);
    if (known === undefined) throw new Refused("not-found", "Broam does not know this thread yet.");
    const f = front();
    const held = f.held.find(({ after }) => after.workspace === workspace && after.thread === thread);
    if (held === undefined) throw new Refused("not-held", "The thread is not held.");
    const currentHeldRun = heldRunForView(store.latestNeed(workspace, thread), questionOf(f, workspace, thread), waitRunOf(held), true, store.removals());
    if (currentHeldRun !== expectedHeldRun) throw new Refused("not-held", "The thread changed since you saw it.");
    const targetRun = held.hold.run;

    const workspaceInfo = front().workspaces.find(({ id }) => id === workspace);
    const info = (workspaceInfo?.catalog ?? []).find((one) => one.instance === instance && one.isAvailable);
    if (info === undefined) throw new Refused("not-found", "This provider is not available in this environment.");
    if (info.models.length > 0 && !info.models.some(({ slug }) => slug === model)) throw new Refused("not-found", "This model is not available on that provider.");

    const { standing, corrections, now: at } = now();
    const heldWorkspaces = new Set(joined.filter((one) => one.held).map(({ id }) => id));
    const room = roomOnOf({ standing, now: at, held: heldWorkspaces, place: (ws, id) => store.thread(ws, id), by: attributions(store), corrections }, { workspace, thread, provider: info.provider, model }, NEARLY);
    if (room === null) throw new Refused("no-room", "Something blocks the thread on the other provider too, by now.");

    const fromPool = standing.pools.get(held.after.reasons[0]?.pool ?? "");
    const fromProvider = fromPool?.limit.provider ?? providerForInstance(workspaceInfo, known.model?.instance ?? "") ?? info.provider;
    // Decides ownership of this held run in the same SQLite transaction that commits the press.
    const added = store.addMove(
      {
        workspace,
        thread,
        kind: "person",
        changeId,
        heldRun: targetRun,
        from: { provider: fromProvider, account: fromPool?.limit.account ?? "", window: fromPool?.limit.window ?? "", periodStart: fromPool?.beganAt ?? null, until: fromPool?.resetsAt ?? null },
        to: { provider: room.pool.limit.provider, account: room.pool.limit.account, window: room.pool.limit.window, instance, model },
        at,
        text: `Moved to ${fullNameOf(room.pool.limit)}`,
        by: person,
      },
      held.hold.endedMove > 0 ? held.hold.endedMove : undefined,
    );
    if (added === null) throw new Refused("not-held", "This thread is already moving to another provider.");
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

    const { standing, corrections, now: at } = now();
    const heldWorkspaces = new Set(joined.filter((one) => one.held).map(({ id }) => id));
    const decision = blockersOf(
      { standing, now: at, held: heldWorkspaces, place: (ws, id) => store.thread(ws, id), by: attributions(store), corrections },
      { workspace, thread, provider, model },
    );
    if (decision.reasons.length === 0) throw new Refused("not-held", "Nothing blocks this thread right now.");
    if (decision.reasons.some(({ kind }) => kind === "provider-limit")) throw new Refused("provider-limit", "The provider's own limit is reached, so the agent cannot be asked.");

    const weekly = drawnOn(standing, provider, model, corrections).filter(({ kind, resetsAt }) => kind === "weekly" && resetsAt !== null);
    if (weekly.length === 0) throw new Refused("no-weekly-pool", "This model draws on no weekly pool, so an override cannot help.");

    const measuredByPool = new Map(standing.measured.pools.map((pool) => [pool.id, pool]));
    const hasPrice = weekly.some(({ id }) => {
      const pool = measuredByPool.get(id);
      return pool !== undefined && medianPercentPerRequest(pool, (charge) => standing.workOf(charge), workspace, thread, store.threadRequests(workspace, thread, pool.limit.provider, pool.limit.account)) !== null;
    });
    if (!hasPrice) throw new Refused("no-price", "The thread has no requests yet, so an answer could not be turned into a percentage.");

    const f = front();
    const held = f.held.find(({ after }) => after.workspace === workspace && after.thread === thread);
    const qRow = questionOf(f, workspace, thread);
    const removals = store.removals();
    const latestPress = store.latestNeed(workspace, thread);
    if (!canPressQuestion(latestPress, qRow, removals)) {
      throw new Refused("not-held", "Broam is already asking or has an answer for this thread.");
    }
    // What stands no longer: a question that is over, and one for a draft whose message has not come.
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

  function label({ thread: { workspace, thread }, owner, "work-type": type, "whole-period": isWhole, saw }: ThreadLabelPayload, person: Person): Record<string, never> {
    if (!store.workspaces().some(({ id }) => id === workspace)) throw new Refused("not-found", "This environment has not joined Broam.");
    const present = labels.labelOf(workspace, thread);
    if (owner !== undefined && (present.owner.value !== saw.owner.value || present.owner.from !== saw.owner.from)) {
      throw new Refused("label-changed", "The thread's budget changed since you saw it.");
    }
    if (type !== undefined && (present["work-type"].value !== saw["work-type"].value || present["work-type"].from !== saw["work-type"].from)) {
      throw new Refused("label-changed", "The thread's type of work changed since you saw it.");
    }
    labels.say(workspace, thread, { ...(owner === undefined ? {} : { owner }), ...(type === undefined ? {} : { "work-type": type }) }, person);
    followLabels(store, drawn().now, { workspace, thread });
    if (isWhole) labels.movePeriod(workspace, thread, person);
    return {};
  }
}

/** Which gates are closed in one state and not in the other, each way. */
function gatesBetween(before: Standing, after: Standing): Pick<Effect, "opens" | "closes"> {
  const opens: GateChange[] = [];
  const closes: GateChange[] = [];
  for (const { id: pool, kind } of after.pools.values()) {
    if (kind !== "weekly") continue;
    for (const budget of inOrder(after.division)) {
      const target = { kind: "budget", budget } as const;
      const [was, is] = [before, after].map((standing) => (budget === UNASSIGNED || standing.division.budgets.has(budget) ? gateOf(standing, budget, pool) : null));
      if (was?.state !== "closed" && is?.state === "closed") closes.push({ target, pool, until: is.reopens });
      if (was?.state === "closed" && is?.state !== "closed") opens.push({ target, pool, until: null });
    }
  }
  return { opens, closes };
}

/** Where a new budget has used its share already, one that keeps it open without a loan: what it used, with what the pool would leave over if nobody borrowed. */
function offersFor(after: Standing, budget: BudgetId, changed: Changed): Effect["offers"] {
  return [...after.pools.values()].flatMap(({ id: pool, kind, slices, reserve, forecast }) => {
    if (kind !== "weekly" || forecast === null || !isUsedUp(slices.get(budget)!)) return [];
    const over = 100 - reserve - forecast.pool.forecast + forecast.borrowing;
    const { ordinary } = slices.get(budget)!;
    const share = Math.floor(Math.min(boundsOf(changed.division, { kind: "budget", budget }, pool).most, ordinary + over));
    return over > WORTH && share > ordinary ? [{ pool, share }] : [];
  });
}

/** Every workspace, project, thread group and work type whose effective budget changes, with each resolved budget-to-budget route and what of this week's use moves along it. */
function coverChangesBetween(store: Store, before: Standing, beforeCovers: Covers, beforeHistory: History, after: Standing, afterCovers: Covers, afterHistory: History): CoverChange[] {
  const allSources: Source[] = [];
  const seen = new Set<string>();
  const add = (source: Source): void => {
    const key = sourceKey(source);
    if (seen.has(key)) return;
    seen.add(key);
    allSources.push(source);
  };
  const joined = new Set<string>();
  const projects = store.projects();
  for (const ws of store.workspaces()) {
    joined.add(ws.id);
    add({ kind: "workspace", workspace: ws.id });
    for (const proj of projects) if (proj.workspace === ws.id) add({ kind: "project", workspace: ws.id, project: proj.id });
  }
  for (const tg of store.threadGroups()) add({ kind: "thread-group", "thread-group": tg.id });
  for (const key of [...beforeCovers.keys(), ...afterCovers.keys()]) add(sourceOf(key));

  const routesBySource = new Map<string, { readonly source: Source; readonly routes: Map<string, Map<string, number>> }>();
  const routeMapOf = (source: Source) => routesBySource.getOrInsertComputed(sourceKey(source), () => ({ source, routes: new Map<string, Map<string, number>>() }));
  const addRoute = (source: Source, from: BudgetId, to: BudgetId): Map<string, number> =>
    routeMapOf(source).routes.getOrInsertComputed(`${from}\n${to}`, () => new Map<string, number>());

  const changedKeys = new Set<string>();
  for (const source of allSources) {
    const key = sourceKey(source);
    if (source.kind === "thread-group" || source.kind === "work-type") {
      const beforeDirect = beforeCovers.get(key) ?? null;
      const afterDirect = afterCovers.get(key) ?? null;
      if (beforeDirect === afterDirect) continue;
      changedKeys.add(key);
      if (beforeDirect !== null && afterDirect !== null) {
        const from = budgetFor(before.division, { owner: beforeDirect });
        const to = budgetFor(after.division, { owner: afterDirect });
        if (from !== to) addRoute(source, from, to);
      }
      continue;
    }
    const from = budgetFor(before.division, { owner: effectiveCover(source, beforeCovers) });
    const to = budgetFor(after.division, { owner: effectiveCover(source, afterCovers) });
    if (from === to) continue;
    changedKeys.add(key);
    addRoute(source, from, to);
  }
  if (changedKeys.size === 0) return [];

  for (const thread of store.threads()) {
    if (!joined.has(thread.workspace)) continue;
    const worker = { workspace: thread.workspace, thread: thread.id };
    const from = budgetFor(before.division, purposeBy(beforeHistory.present(worker)));
    const to = budgetFor(after.division, purposeBy(afterHistory.present(worker)));
    if (from === to) continue;
    const governing = afterHistory.sourcesAt(worker, Infinity).find((source) => changedKeys.has(sourceKey(source)));
    if (governing?.kind === "thread-group" || governing?.kind === "work-type") addRoute(governing, from, to);
  }

  const weeklyPools = after.measured.pools.filter(({ limit }) => kindOf(limit) === "weekly");
  for (const { id: pool, state } of weeklyPools) {
    for (const charge of state?.present?.charges ?? []) {
      const beforeWork = before.workOf(charge);
      const afterWork = after.workOf(charge);
      const from = budgetFor(before.division, beforeWork.purpose, charge.interval);
      const to = budgetFor(after.division, afterWork.purpose, charge.interval);
      if (from === to) continue;
      const governing = afterHistory.sourcesAt(afterWork, charge.interval).find((source) => changedKeys.has(sourceKey(source)));
      if (governing === undefined) continue;
      const byPool = addRoute(governing, from, to);
      byPool.set(pool, (byPool.get(pool) ?? 0) + charge.percent);
    }
  }

  const afterOrder = new Map(inOrder(after.division).map((id, index) => [id, index]));
  const beforeOrder = new Map(inOrder(before.division).map((id, index) => [id, index]));
  const orderOf = (map: ReadonlyMap<BudgetId, number>, id: BudgetId): number => map.get(id) ?? Number.MAX_SAFE_INTEGER;
  const ref = (division: Standing["division"], id: BudgetId): BudgetRef => ({ id, name: budgetName(division, id) });

  return [...routesBySource.values()]
    .filter(({ routes }) => routes.size > 0)
    .map(({ source, routes }) => ({
      source,
      routes: [...routes.entries()]
        .map(([pair, byPool]) => {
          const [fromId, toId] = pair.split("\n") as [BudgetId, BudgetId];
          const used = weeklyPools.flatMap(({ id: pool }) => {
            const amount = tenth(byPool.get(pool) ?? 0);
            return amount > 0 ? [{ pool, used: amount }] : [];
          });
          return { from: ref(before.division, fromId), to: ref(after.division, toId), used };
        })
        .sort((a, b) => orderOf(afterOrder, a.to.id) - orderOf(afterOrder, b.to.id) || orderOf(beforeOrder, a.from.id) - orderOf(beforeOrder, b.from.id)),
    }));
}
