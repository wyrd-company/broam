import { randomUUID } from "node:crypto";

import { readyItems } from "../allowances/ready.ts";
import { Refused, withFinished, type Budgets } from "../budgets/budgets.ts";
import { budgetFor, UNASSIGNED, type Division } from "../budgets/division.ts";
import type { Estimate } from "../budgets/estimates.ts";
import type { Changes, Made } from "../changes/changes.ts";
import { budgetName } from "../decisions/decisions.ts";
import type { PoolNow, Standings } from "../decisions/standing.ts";
import type { BudgetId, BudgetRef, BudgetRemoved, EpicFinished, ErrorAnswer, FinishedEpic, FinishRequest, KnownProvider, Owner, PoolId, ReturnedShare } from "../interface/http-api.generated.ts";
import type { Labels } from "../labels/labels.ts";
import { WEEK, type Limit, type Seconds } from "../pools/types.ts";
import { ESTIMATE, READY, type Finish, type Shared, type Store, type StoredFinish } from "../store/store.ts";
import { poolRefOf } from "./overrides.ts";
import type { Front } from "./people.ts";
import { time, timeOrNull } from "./words.ts";

export interface Parts {
  readonly store: Store;
  readonly budgets: Budgets;
  readonly labels: Labels;
  readonly changes: Changes;
  readonly standings: Standings;
  readonly front: () => Pick<Front, "held" | "running" | "going">;
  readonly now: () => Seconds;
}

/** Why a report finishes nothing. */
export interface ReportRefused {
  readonly status: 404 | 409 | 422;
  readonly error: ErrorAnswer["error"];
}

/** Until when the end of an epic can be undone: for a week after the last reset that is known, so that a person who looks once a week still can. */
export function undoUntil(pools: Iterable<Pick<PoolNow, "kind" | "resetsAt">>, now: Seconds): Seconds {
  const resets = [...pools].flatMap(({ kind, resetsAt }) => (kind === "weekly" && resetsAt !== null ? [resetsAt] : []));
  return Math.max(now + (resets.length === 0 ? WEEK : 0), ...resets) + WEEK;
}

const refTo = (division: Division, budget: BudgetId): BudgetRef => ({ id: budget, name: budgetName(division, budget) });

/** The end of epics: what one comes to, who may report it, and what the page says of it. */
export class Finishing {
  readonly #parts: Parts;
  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** What ends with an epic, as one change. It is called while that change is made. */
  #finish(epic: Owner, change: string, report: Finish["report"]): Made & { readonly name: string; readonly returned: Shared | null; readonly into: BudgetRef } {
    const { store, budgets, standings, now } = this.#parts;
    const before = budgets.now();
    const changed = withFinished(before, epic);
    const own = before.division.budgets.get(epic) ?? null;
    const settings = budgets.settingsFor(changed);
    if (this.#estimateOf(epic) !== undefined) settings.set(ESTIMATE(epic), null);
    for (const item of this.#marksOf(epic)) settings.set(READY(item), null);
    const name = this.#nameOf(epic);
    const returned = own === null ? null : { share: own.share, only: [...own.only] };
    store.addFinish({ change, epic, name, returned, report });
    return { settings, revises: own !== null, undoUntil: undoUntil(standings.now.pools.values(), now()), name, returned, into: refTo(changed.division, changed.into) };
  }
  #estimateOf = (epic: Owner): Estimate | undefined => this.#parts.store.settings().get(ESTIMATE(epic)) as Estimate | undefined;
  /** What a page calls an epic that goes on. */
  #nameOf = (epic: Owner): string => this.#parts.budgets.now().division.budgets.get(epic)?.name ?? this.#estimateOf(epic)?.name ?? epic.slice(epic.indexOf("/") + 1);
  #marksOf(epic: Owner): string[] {
    return readyItems(this.#parts.store).flatMap(({ id, work }) => (work.kind === "owner" && work.owner === epic ? [id] : []));
  }

  /** What a person's change does that finishes an epic. */
  byPerson(epic: Owner, change: string): Made {
    const { store, budgets, front } = this.#parts;
    const { budgets: all, finished } = budgets.now().division;
    if (finished.has(epic)) throw new Refused("not-found", "This epic is finished already.");
    const hasRelease = (front().going.releases ?? []).some(({ endedAt, to }) => endedAt === null && "owner" in to && to.owner === epic);
    if (!all.has(epic) && this.#estimateOf(epic) === undefined && this.#marksOf(epic).length === 0 && !hasRelease) throw new Refused("not-found", "Broam has nothing of this epic that could end.");
    const { into, ...made } = this.#finish(epic, change, null);
    return { ...made, answer: { "counts-in": into } satisfies Omit<BudgetRemoved, "undo-until"> };
  }

  /** What a person's change does that takes a finished epic off the page. */
  dismiss(change: string): Made {
    if (!this.#shown().some((one) => one.change === change)) throw new Refused("not-found", "The page does not show this any more.");
    this.#parts.store.dismissFinish(change);
    return {};
  }

  /** Finishes an epic for the agent that runs it, or says why not. The first thing that is so decides, as the definition of the report lists them. */
  report(workspace: string, epic: Owner, { "report-id": id, thread }: FinishRequest): EpicFinished | ReportRefused {
    const { store, budgets, labels, changes } = this.#parts;
    const refused = (status: ReportRefused["status"], code: string, message: string): ReportRefused => ({ status, error: { code, message } });
    return store.transaction(() => {
      const same = store.finishBy(workspace, id);
      if (same !== null) {
        const { "undo-until": _, ...answer } = store.change(same.change)!.answer;
        return { ...(answer as unknown as EpicFinished), "put-back-at": timeOrNull(same.undoneAt) };
      }
      if (store.thread(workspace, thread) === undefined) return refused(404, "unknown-thread", "Broam does not know this thread yet. Ask again in a minute.");
      const history = labels.history();
      const ownerOf = (one: string, of = workspace): Owner | null => history.present({ workspace: of, thread: one }).owner.value;
      const owner = ownerOf(thread);
      if (owner !== epic) return refused(422, "epic-not-this-thread", `This thread works for ${owner === null || owner === UNASSIGNED ? "no project or epic" : owner}, and not for ${epic}. If it runs that epic, label it with the epic first.`);

      const { division } = budgets.now();
      const others = this.#others(epic, { workspace, thread }, ownerOf);
      const ended = store.finished().find((one) => one.epic === epic);
      if (ended !== undefined) return { epic, name: ended.name, finished: endView(ended), already: true, "put-back-at": null, returned: null, "counts-in": refTo(division, budgetFor(division, epic)), ...others };
      const name = this.#nameOf(epic);
      if (store.endOf(epic) === "kept-open") return refused(409, "epic-kept-open", `A person put ${name} back after an agent had finished it. It stays open until a person finishes it. Do not report it again.`);
      if (history.ancestorsOf(workspace, thread).slice(1).some((one) => ownerOf(one) === epic)) return refused(422, "epic-run-by-another", `Another thread of ${name} started this one, and that thread reports the end of the epic. Tell it that your part is done.`);
      if (!this.#hasWorked(workspace, thread, epic)) return refused(409, "epic-not-counted", `Broam has not counted yet what this thread used for ${name}. Report it again in ten minutes.`);

      const change = `finish-${randomUUID()}`;
      const answer = changes.make(change, "epic.finish", null, () => {
        const { name: called, returned, into, ...made } = this.#finish(epic, change, { workspace, thread, id });
        const answered: EpicFinished = { epic, name: called, finished: { at: time(this.#parts.now()), by: "agent" }, already: false, "put-back-at": null, returned: this.#returned(returned), "counts-in": into, ...others };
        return { ...made, answer: { ...answered } };
      });
      const { "undo-until": _, ...answered } = answer;
      return answered as unknown as EpicFinished;
    });
  }

  /** Whether a thread's own use was counted from an interval at whose end it worked for the epic already, in a present week or in one that is over. */
  #hasWorked(workspace: string, thread: string, epic: Owner): boolean {
    const { store, labels, standings } = this.#parts;
    const [history, { measured, workOf }] = [labels.history(), standings.now];
    const isProof = (interval: Seconds): boolean => history.ownerThen({ workspace, thread }, interval) === epic;
    return (
      measured.pools.some(({ state }) => state?.present?.charges.some((charge) => {
        const who = workOf(charge);
        return who.workspace === workspace && who.thread === thread && isProof(charge.interval);
      })) || store.settledUseOf(workspace, thread, epic).some(isProof)
    );
  }

  /** How many other threads of an epic have a turn in progress, and how many of them and of its starts wait. */
  #others(epic: Owner, own: { readonly workspace: string; readonly thread: string }, ownerOf: (thread: string, workspace: string) => Owner | null): Pick<EpicFinished, "running" | "waiting"> {
    const { running, held, going } = this.#parts.front();
    const count = (threads: readonly { readonly workspace: string; readonly thread: string }[]): number =>
      [...new Map(threads.map((one) => [JSON.stringify([one.workspace, one.thread]), one])).values()].filter(({ workspace, thread }) => !(workspace === own.workspace && thread === own.thread) && ownerOf(thread, workspace) === epic).length;
    const starts = new Set(going.held.flatMap(({ id, label }) => (id !== undefined && label?.owner.value === epic ? [id] : [])));
    return { running: count(running), waiting: count(held.map(({ after }) => after)) + starts.size };
  }

  #returned(shared: Shared | null): ReturnedShare | null {
    const { pools } = this.#parts.standings.now;
    return shared === null ? null : { share: shared.share, exceptions: shared.only.map(([id, share]) => ({ pool: poolRefOf(pools.get(id)?.limit ?? limitOf(id)), share })) };
  }

  /** The ends that the page shows: of epics that are still finished, for as long as they can be undone and until a person takes them away. */
  #shown(): StoredFinish[] {
    const now = this.#parts.now();
    return this.#parts.store.finished().filter(({ isDismissed, undoUntil: until }) => !isDismissed && until >= now);
  }
  views(): FinishedEpic[] {
    const { store, budgets } = this.#parts;
    const { division } = budgets.now();
    const workspaces = new Map(store.workspaces().map(({ id, name }) => [id, name]));
    return this.#shown().map(({ change, epic, name, at, by, report, returned, undoUntil: until }) => ({
      change,
      epic,
      name,
      at: time(at),
      by: by === null ? null : (by.name ?? by.subject),
      // One that was removed since has only its ID.
      workspace: report === null ? null : { id: report.workspace, name: workspaces.get(report.workspace) ?? report.workspace },
      returned: this.#returned(returned),
      "counts-in": refTo(division, budgetFor(division, epic)),
      "undo-until": time(until),
    }));
  }
}

/** When an epic was finished, and by whom. */
export const endView = ({ at, report }: Pick<StoredFinish, "at" | "report">): EpicFinished["finished"] => ({ at: time(at), by: report === null ? "person" : "agent" });

/** The limit of a pool that is not there any more, as far as its ID says. */
function limitOf(id: PoolId): Limit {
  const [provider, window] = id.split("/") as [KnownProvider, string];
  return { provider, window, account: "", length: WEEK };
}
