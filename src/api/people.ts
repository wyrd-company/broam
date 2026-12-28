import { randomUUID } from "node:crypto";

import { withEditedBudget, withLending, withNewBudget, withoutOne, withShares, Refused, type Budgets, type Changed, type There } from "../budgets/budgets.ts";
import { boundsOf, budgetFor, inOrder, UNASSIGNED } from "../budgets/division.ts";
import { isUsedUp } from "../budgets/payments.ts";
import type { Changes } from "../changes/changes.ts";
import { budgetName, capGateOf, gateOf } from "../decisions/decisions.ts";
import type { Going, Standing, Standings } from "../decisions/standing.ts";
import type { BudgetAdded, BudgetId, BudgetRemoved, Changed as Made, Effect, GateChange, Label, NewBudget, SignedCall, ThreadLabelPayload, ThreadList } from "../interface/http-api.generated.ts";
import { sourceKey, type Labels } from "../labels/labels.ts";
import { nameOf } from "../pools/limits.ts";
import type { Person, Store } from "../store/store.ts";
import type { HeldThread } from "../turns/turns.ts";
import { divisionView, type Drawn } from "./division.ts";
import { overview, typesOf, type Known } from "./overview.ts";
import type { Actions } from "./server.ts";

export interface Parts {
  readonly store: Store;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly changes: Changes;
  readonly standings: Standings;
  readonly drawn: () => Omit<Drawn, "standing" | "covers">;
  readonly front: () => Front;
}

/** What is known where the servers are followed and turns are decided. */
export interface Front {
  readonly workspaces: Known["workspaces"];
  /** The threads that are held, in the order in which they go on. */
  readonly held: readonly HeldThread[];
  /** What loans depend on. */
  readonly going: Going;
}

/** More than this is left over, by the forecast, before a new budget is offered a part of it. */
const WORTH = 2;

/** What a person can read and change, by the action. */
export function peopleActions({ store, budgets, labels, changes, standings, drawn, front }: Parts): Actions {
  const by = ({ caller: { user } }: SignedCall): Person => ({ issuer: user.issuer, subject: user.subject, name: user.name });
  /** Where everything stands, with what runs have set aside by now. Those come between two refreshes. */
  const current = (): Standing => ({ ...standings.now, claims: front().going.claims });
  const now = (): Drawn => ({ ...drawn(), standing: current(), covers: budgets.now().covers });
  const there = (): There => ({
    pools: new Map([...standings.now.pools.values()].filter(({ kind }) => kind === "weekly").map(({ id, limit }) => [id, nameOf(limit)])),
    sources: new Set([
      ...store.workspaces().map(({ id }) => sourceKey({ kind: "workspace", workspace: id })),
      ...store.projects().map(({ workspace, id }) => sourceKey({ kind: "project", workspace, project: id })),
      ...store.threadGroups().map(({ id }) => sourceKey({ kind: "thread-group", "thread-group": id })),
    ]),
  });
  /** Makes a change with what follows from it, and has everything decided by it at once. */
  const make = <Answer extends Made>(id: string, action: string, call: SignedCall, work: Parameters<Changes["make"]>[3]): Answer => {
    const answer = changes.make(id, action, by(call), work);
    standings.refresh();
    return answer as unknown as Answer;
  };

  /** Makes a change that is not kept, and says what it did. So a preview can never say something else than what a save then does. */
  const preview = (action: string, setsLimit: boolean, change: () => Changed & { readonly budget?: BudgetId }): Effect =>
    store.tried(() => {
      const before = current();
      const changed = change();
      changes.make(randomUUID(), action, { issuer: "", subject: "", name: null }, () => ({ settings: budgets.settingsFor(changed), setsLimit }));
      const after = standings.work();
      const { opens, closes } = gatesBetween(before, after);
      const budget = changed.budget ?? null;
      return { division: divisionView({ ...drawn(), standing: after, covers: changed.covers }), budget, changes: changed.changes, notes: changed.notes, opens, closes, offers: budget === null ? [] : offersFor(after, budget, changed) };
    });
  /** The held threads with what they are for now. */
  const heldThreads = (): Known["held"] => {
    const present = labels.present();
    return front().held.map((one) => ({ ...one, label: present(one.seen.workspace, one.seen.id) as Label }));
  };
  const added = (budget: NewBudget): ReturnType<typeof withNewBudget> => withNewBudget(budgets.now(), budget, there());

  return {
    overview: (_payload, _call, address) => overview({ ...now(), workspaces: front().workspaces, projects: store.projects(), threads: store.threads(), threadGroups: store.threadGroups(), heldResets: store.heldResets(), xolotlSilentSince: store.state("xolotl-silent-since"), workTypes: store.workTypes(), held: heldThreads(), address }),
    threads: ({ threads }): ThreadList => {
      const { division } = standings.now;
      const isKnown = new Set(store.threads().map(({ workspace, id }) => JSON.stringify([workspace, id])));
      const present = labels.present();
      const isHeld = new Set(front().held.map(({ after }) => JSON.stringify([after.workspace, after.thread])));
      return {
        threads: threads.filter(({ workspace, thread }) => isKnown.has(JSON.stringify([workspace, thread]))).map((thread) => {
          const label = present(thread.workspace, thread.thread);
          return { thread, budget: budgetFor(division, label.owner.value), "work-type": label["work-type"].value, held: isHeld.has(JSON.stringify([thread.workspace, thread.thread])) };
        }),
        budgets: inOrder(division).map((id) => ({ id, name: budgetName(division, id) })),
        "work-types": typesOf({ workTypes: store.workTypes(), standing: standings.now }),
      };
    },
    "shares.preview": ({ changes: wanted }) => preview("shares.save", wanted.some(({ share }) => share !== null), () => withShares(budgets.now(), wanted, there())),
    "shares.save": ({ "change-id": id, changes: wanted }, call) => make<Made>(id, "shares.save", call, () => ({ settings: budgets.settingsFor(withShares(budgets.now(), wanted, there())), setsLimit: wanted.some(({ share }) => share !== null) })),
    "budget.preview": ({ budget }) => preview("budget.add", true, () => added(budget)),
    "budget.add": ({ "change-id": id, budget: wanted }, call) =>
      make<BudgetAdded>(id, "budget.add", call, () => {
        const changed = added(wanted);
        return { answer: { budget: changed.budget }, settings: budgets.settingsFor(changed), setsLimit: true };
      }),
    "budget.edit": ({ "change-id": id, budget, name, covers }, call) => make<Made>(id, "budget.edit", call, () => ({ settings: budgets.settingsFor(withEditedBudget(budgets.now(), budget, name, covers, there())) })),
    "budget.remove": ({ "change-id": id, budget }, call) =>
      make<BudgetRemoved>(id, "budget.remove", call, () => {
        const changed = withoutOne(budgets.now(), budget);
        return { answer: { "counts-in": { id: changed.into, name: budgetName(changed.division, changed.into) } }, settings: budgets.settingsFor(changed) };
      }),
    "lending.save": ({ "change-id": id, budget, lends }, call) => make<Made>(id, "lending.save", call, () => ({ settings: budgets.settingsFor(withLending(budgets.now(), budget, lends)) })),
    "thread.label": (payload, call) => make<Made>(payload["change-id"], "thread.label", call, () => label(payload, by(call))),
    "change.undo": ({ "change-id": id, undo }, call) => {
      const answer = changes.undo(id, undo, by(call));
      standings.refresh();
      return answer as unknown as Made;
    },
  };

  function label({ thread: { workspace, thread }, owner, "work-type": type, "whole-period": isWhole }: ThreadLabelPayload, person: Person): Record<string, never> {
    if (!store.workspaces().some(({ id }) => id === workspace)) throw new Refused("not-found", "This environment has not joined Broam.");
    labels.say(workspace, thread, { ...(owner === undefined ? {} : { owner }), ...(type === undefined ? {} : { "work-type": type }) }, person);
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
    const compare = (target: GateChange["target"], isThere: (standing: Standing) => boolean, gate: (standing: Standing) => ReturnType<typeof capGateOf> | ReturnType<typeof gateOf>): void => {
      const [was, is] = [before, after].map((standing) => (isThere(standing) ? gate(standing) : null));
      if (was?.state !== "closed" && is?.state === "closed") closes.push({ target, pool, until: is.reopens });
      if (was?.state === "closed" && is?.state !== "closed") opens.push({ target, pool, until: null });
    };
    for (const budget of inOrder(after.division)) compare({ kind: "budget", budget }, ({ division }) => budget === UNASSIGNED || division.budgets.has(budget), (standing) => gateOf(standing, budget, pool));
    for (const type of new Set([...before.division.caps.keys(), ...after.division.caps.keys()])) compare({ kind: "type-cap", "work-type": type }, ({ division }) => division.caps.has(type), (standing) => capGateOf(standing, type, pool));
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
