import { randomUUID } from "node:crypto";

import { withEditedBudget, withNewBudget, withoutOne, withShares, Refused, type Budgets, type Changed, type There } from "../budgets/budgets.ts";
import { boundsOf, budgetFor, UNASSIGNED } from "../budgets/division.ts";
import type { Changes } from "../changes/changes.ts";
import { budgetName, capGateOf, gateOf } from "../decisions/decisions.ts";
import type { Standing, Standings } from "../decisions/standing.ts";
import type { BudgetAdded, BudgetId, BudgetRemoved, Changed as Made, Effect, GateChange, NewBudget, PoolId, SignedCall, ThreadLabelPayload, ThreadList } from "../interface/http-api.generated.ts";
import { sourceKey, type Labels } from "../labels/labels.ts";
import { kindOf, nameOf } from "../pools/limits.ts";
import type { Seconds } from "../pools/types.ts";
import type { Person, Store } from "../store/store.ts";
import { divisionView, inOrder, type Drawn } from "./division.ts";
import { overview, typesOf, type Known } from "./overview.ts";
import type { Actions } from "./server.ts";

export interface Parts {
  readonly store: Store;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly changes: Changes;
  readonly standings: Standings;
  readonly drawn: () => Omit<Drawn, "standing" | "covers">;
  readonly known: () => Omit<Known, keyof Drawn | "address" | "workTypes">;
}

/** More than this is left over, by the forecast, before a new budget is offered a part of it. */
const WORTH = 2;

/** What a person can read and change, by the action. */
export function peopleActions({ store, budgets, labels, changes, standings, drawn, known }: Parts): Actions {
  const by = ({ caller: { user } }: SignedCall): Person => ({ issuer: user.issuer, subject: user.subject, name: user.name });
  const now = (): Drawn => ({ ...drawn(), standing: standings.now, covers: budgets.now().covers });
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
  const preview = (action: string, change: () => Changed & { readonly budget?: BudgetId }): Effect =>
    store.tried(() => {
      const before = standings.now;
      const changed = change();
      changes.make(randomUUID(), action, { issuer: "", subject: "", name: null }, () => ({ settings: budgets.settingsFor(changed) }));
      const after = standings.work();
      const { opens, closes } = gatesBetween(before, after);
      const budget = changed.budget ?? null;
      return { division: divisionView({ ...drawn(), standing: after, covers: changed.covers }), budget, changes: changed.changes, notes: changed.notes, opens, closes, offers: budget === null ? [] : offersFor(after, budget, changed) };
    });
  const added = (budget: NewBudget): ReturnType<typeof withNewBudget> => withNewBudget(budgets.now(), budget, there());

  return {
    overview: (_payload, _call, address) => overview({ ...now(), ...known(), workTypes: store.workTypes(), address }),
    threads: ({ threads }): ThreadList => {
      const { division } = standings.now;
      const isKnown = new Set(store.threads().map(({ workspace, id }) => JSON.stringify([workspace, id])));
      const present = labels.present();
      return {
        threads: threads.filter(({ workspace, thread }) => isKnown.has(JSON.stringify([workspace, thread]))).map((thread) => {
          const label = present(thread.workspace, thread.thread);
          return { thread, budget: budgetFor(division, label.owner.value), "work-type": label["work-type"].value, held: false };
        }),
        budgets: inOrder(division).map((id) => ({ id, name: budgetName(division, id) })),
        "work-types": typesOf({ workTypes: store.workTypes(), standing: standings.now }),
      };
    },
    "shares.preview": ({ changes: wanted }) => preview("shares.save", () => withShares(budgets.now(), wanted, there())),
    "shares.save": ({ "change-id": id, changes: wanted }, call) => make<Made>(id, "shares.save", call, () => ({ settings: budgets.settingsFor(withShares(budgets.now(), wanted, there())) })),
    "budget.preview": ({ budget }) => preview("budget.add", () => added(budget)),
    "budget.add": ({ "change-id": id, budget: wanted }, call) =>
      make<BudgetAdded>(id, "budget.add", call, () => {
        const changed = added(wanted);
        return { answer: { budget: changed.budget }, settings: budgets.settingsFor(changed) };
      }),
    "budget.edit": ({ "change-id": id, budget, name, covers }, call) => make<Made>(id, "budget.edit", call, () => ({ settings: budgets.settingsFor(withEditedBudget(budgets.now(), budget, name, covers, there())) })),
    "budget.remove": ({ "change-id": id, budget }, call) =>
      make<BudgetRemoved>(id, "budget.remove", call, () => {
        const changed = withoutOne(budgets.now(), budget);
        return { answer: { "counts-in": { id: changed.into, name: budgetName(changed.division, changed.into) } }, settings: budgets.settingsFor(changed) };
      }),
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
    labels.follow();
    if (isWhole) labels.movePeriod(workspace, thread, presentPeriods(drawn()));
    return {};
  }
}

/** The first interval of each weekly pool's present period. */
const presentPeriods = ({ measured }: Pick<Drawn, "measured">): Map<PoolId, Seconds> => new Map(measured.pools.flatMap(({ id, limit, state }) => (kindOf(limit) === "weekly" && state?.present ? [[id, Math.min(state.present.start, state.present.from)] as const] : [])));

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

/** Where a new budget has used its share already, one that keeps it open: what it used, with what the pool would leave over. */
function offersFor(after: Standing, budget: BudgetId, changed: Changed): Effect["offers"] {
  return [...after.pools.values()].flatMap(({ id: pool, kind, slices, reserve, forecast }) => {
    if (kind !== "weekly" || forecast === null || !gateOf(after, budget, pool).reasons.some((reason) => reason.kind === "budget")) return [];
    const over = 100 - reserve - forecast.pool.forecast;
    const { ordinary } = slices.get(budget)!;
    const share = Math.floor(Math.min(boundsOf(changed.division, { kind: "budget", budget }, pool).most, ordinary + over));
    return over > WORTH && share > ordinary ? [{ pool, share }] : [];
  });
}
