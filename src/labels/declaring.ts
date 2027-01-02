import { CannotApply, living, projectKey, resolve } from "../budgets/catalog.ts";
import type { BudgetId, ThreadId, ThreadRef, Warning, WorkspaceId, WorkType } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { Books } from "../store/books.ts";
import type { Speaker, Store } from "../store/store.ts";
import { STEPS, unknownType, workTypeNames } from "../work-types/work-types.ts";
import { repoOf, type ProjectSource } from "./repo.ts";

// What is written down of a thread, from which follows what it counts for.

type Of = { readonly workspace: WorkspaceId; readonly thread: ThreadId };
const DECIDED = { kind: "operator-decides", text: "An operator has set what this thread counts for. What it declares is kept and changes nothing as long as that stays." } as const;

/** What an agent says of its thread. What is not named stays as it is, and `null` takes it away. */
export interface ThreadLabel {
  readonly epic?: BudgetId | null;
  readonly workType?: WorkType | null;
  readonly operator?: string | null;
}

/** Keeps what an agent says of its thread, and gives what it has to know of that. It can only declare an active epic, and what an operator set stays. */
export function label(store: Pick<Store, "books" | "addLabelEvent">, of: Of, { epic, workType, operator }: ThreadLabel, by: Speaker, now: Seconds): Warning[] {
  const { books } = store;
  const warnings: Warning[] = [];
  const say = (part: "work-type" | "operator", value: string | null): void => store.addLabelEvent({ kind: "said", ...of, part, value, by }, now);
  books.transaction(() => {
    if (epic !== undefined) {
      const found = epic === null ? null : living(epic, (id) => books.budget(id));
      if (epic !== null) {
        if (found === null) throw new CannotApply([`There is no budget ${epic}`], "unknown-budget");
        if (found.kind !== "epic") throw new CannotApply([`${found.name} is no epic, and a thread can only declare an epic`], "not-an-epic");
        if (found.status !== "active") throw new CannotApply([`${found.name} is closed`], "epic-closed");
      }
      books.declare(of, found?.id ?? null, now);
      if (books.hasPin(of)) warnings.push(DECIDED);
    }
    if (workType !== undefined) {
      const types = workTypeNames(books);
      const unknown = workType === null ? null : unknownType(workType, types);
      if (unknown !== null) warnings.push(unknown);
      // A step is kept for the report, but never in the place of a type.
      if (unknown === null || (STEPS.has(workType!) && !types.has(books.said(of, "work-type") ?? ""))) say("work-type", workType);
    }
    if (operator !== undefined) say("operator", operator);
  });
  return warnings;
}

/** Keeps the budget that whoever began a thread named for it: by its ID, by a path of Broam 0.2, or `unassigned`. It can be any that is active. */
export function declareOwner({ books }: Pick<Store, "books">, of: Of, reference: string, now: Seconds): Warning[] {
  const { budget, warnings } = ownerOf(books, reference);
  if (budget !== null) books.declare(of, budget, now);
  return [...warnings, ...(budget !== null && books.hasPin(of) ? [DECIDED] : [])];
}
/** What the `owner` of a start leads to, before there is a thread. */
export function ownerOf(books: Books, reference: string): { readonly budget: BudgetId | null; readonly warnings: readonly Warning[] } {
  const found = resolve(books, reference)?.budget;
  if (found === undefined) {
    if (reference.startsWith("bdg_")) throw new CannotApply([`There is no budget ${reference}`], "unknown-budget");
    return { budget: null, warnings: [{ kind: "unknown-path", text: `Broam knows no budget by the path ${reference}, so this counts as if it had named none.` }] };
  }
  const warnings: readonly Warning[] = found.status === "active" ? [] : [{ kind: "budget-closed", text: `${found.name} is closed, so what comes next decides.` }];
  return { budget: found.id, warnings };
}

/** Sets what threads count for, whatever else says something about them, or takes that away with `null`. Call it in the transaction of a change set. */
export function attribute({ books }: Pick<Store, "books">, threads: readonly ThreadRef[], budget: BudgetId | null, changeSet: string, now: Seconds): void {
  books.transaction(() => {
    const found = budget === null ? null : living(budget, (id) => books.budget(id));
    if (budget !== null && found === null) throw new CannotApply([`There is no budget ${budget}`], "unknown-budget");
    if (found !== null && found.parent !== null) throw new CannotApply([`${found.name} is a sub-slice, and a thread counts for a budget`]);
    if (found !== null && found.status !== "active") throw new CannotApply([`${found.name} is closed`]);
    for (const thread of threads) books.pin(thread, found?.id ?? null, changeSet, now);
  });
}

/** Keeps where T3 Code has each thread, with the repository of its project, when that is something else than before. A project that is not among `projects` keeps the repository that was found for it, until the thread is in another. */
export function followPlaces({ books }: Pick<Store, "books">, projects: readonly (ProjectSource & { readonly workspace: WorkspaceId; readonly id: string })[], now: Seconds): void {
  books.transaction(() => {
    const repos = new Map(projects.map((one) => [projectKey({ workspace: one.workspace, project: one.id }), repoOf(one)]));
    for (const { workspace, thread, project, group, before } of books.placed()) {
      const repo = repos.get(projectKey({ workspace, project })) ?? (before?.project === project ? before.repo : null);
      if (before === null || repo !== before.repo || project !== before.project || group !== before.group) books.place({ workspace, thread }, { repo, project, group }, now);
    }
  });
}
