import type { BudgetId, Places, ProjectPlace, Rules } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import { NO_RULES, type Books, type StoredBudget } from "../store/books.ts";
import type { Store } from "../store/store.ts";
import { ulid } from "./ids.ts";
import { tenth } from "./tenths.ts";

// The budgets of 0.3: what there is, and every way in which it changes.

/** Why a change cannot be made, each reason in words for a person and without a full stop. `code` is that of the HTTP API. */
export class CannotApply extends Error {
  readonly code: "cannot-apply" | "unknown-budget" | "not-an-epic" | "epic-closed" | "epic-not-this-thread" | "epic-not-this-workspace" | "no-epic-budget";
  readonly problems: readonly string[];

  constructor(problems: readonly string[], code: CannotApply["code"] = "cannot-apply") {
    super(`${problems.join(". ")}.`);
    this.code = code;
    this.problems = problems;
  }
}
const refuse = (problem: string, code?: CannotApply["code"]): never => {
  throw new CannotApply([problem], code);
};

/** Leads from a budget that was merged to the one that it became a part of. */
export function living(id: BudgetId, by: (id: BudgetId) => StoredBudget | null | undefined): StoredBudget | null {
  let found = by(id) ?? null;
  while (found?.mergedInto != null) found = by(found.mergedInto) ?? null;
  return found;
}

/** What an ID, a path of Broam 0.2 or `unassigned` leads to. `isDirect` is `false` for the path of an epic that had no budget, which leads to its product's. */
export function resolve(books: Books, reference: string): { readonly budget: StoredBudget; readonly isDirect: boolean } | null {
  const alias = books.alias(reference);
  const budget = living(alias?.budget ?? reference, (id) => books.budget(id));
  return budget === null ? null : { budget, isDirect: alias?.isDirect ?? true };
}

const isShared = ({ parent, status }: StoredBudget): boolean => parent === null && status === "active";
/** What is kept back: whatever neither a budget nor Unassigned has. */
export const reserveOf = (budgets: readonly StoredBudget[]): number => tenth(100 - budgets.filter(isShared).reduce((sum, { share }) => sum + share, 0));
/** Every thread group whose threads count in a budget, its own one first. */
export const groupsOf = ({ threadGroup, rules }: StoredBudget): readonly string[] => [...(threadGroup === null ? [] : [threadGroup]), ...rules["thread-groups"]];

/** The share that a closed budget had until it was closed. */
export const lastShare = (books: Books, { id, share, closedAt }: StoredBudget): number => (closedAt === null ? share : (books.shareBefore(id, closedAt) ?? 0));

/**
 * What of a closed budget's last seven days counts in Unassigned, which got its share: as much as the share came to, so that
 * closing makes no new room, and no more, so that work which has nothing to do with it is not held for what it had borrowed.
 * It is worked out anew each time, so it ages out with what was used, and is the budget's own again once that is reopened.
 */
export const passedOn = ({ spent7d, share, capacity }: { /** Without what allowances paid. */ readonly spent7d: number; /** `lastShare` of it. */ readonly share: number; readonly capacity: number | null }): number =>
  capacity === null ? spent7d : Math.min(spent7d, (share / 100) * capacity);

export type Sharing = Partial<Pick<StoredBudget, "lends" | "neverBorrows">>;
/** What only an epic has. */
export type OfEpic = Partial<Pick<StoredBudget, "outcomes" | "githubUrl" | "estimateUsd" | "tasksTotal" | "tasksDone" | "autoCloseGrant">>;
export type NewBudget = Pick<StoredBudget, "name" | "share"> & { readonly kind: "ongoing" | "epic" } & Partial<Pick<StoredBudget, "description" | "rules" | "threadGroup">> & Sharing & OfEpic;
/** What is not named stays as it is. */
export type BudgetPatch = Partial<Pick<StoredBudget, "name" | "description" | "share" | "rules" | "threadGroup">> & Sharing & OfEpic;
/** All of a sub-slice. One without an `id` is a new one. */
export type SubSlice = Pick<StoredBudget, "name" | "share"> & { readonly id?: BudgetId; readonly parent: BudgetId; readonly rules: Places; readonly description?: string; readonly priority?: number };

const EPIC_ONLY = ["outcomes", "githubUrl", "estimateUsd", "tasksTotal", "tasksDone", "autoCloseGrant"] as const;

const unique = <One>(all: readonly One[]): One[] => [...new Map(all.map((one) => [JSON.stringify(one), one])).values()];
const places = (rules: Places): Places => ({ repos: unique(rules.repos.map((repo) => repo.toLowerCase())), projects: unique(rules.projects.map(({ workspace, project }) => ({ workspace, project }))), workspaces: unique(rules.workspaces) });
const normal = (rules: Rules): Rules => ({ "work-types": unique(rules["work-types"]), "thread-groups": unique(rules["thread-groups"]), ...places(rules), operator: rules.operator });

/**
 * The changes of budgets that are made together. Each is made at once, so that the next one sees it. Only what all of them
 * come to has to be sound, so a share can be taken from one budget after it was given to another.
 */
export class Edit {
  readonly #books: Books;
  readonly #now: Seconds;

  constructor(books: Books, now: Seconds) {
    this.#books = books;
    this.#now = now;
  }

  /** A budget or a sub-slice that can be changed. */
  #active(id: BudgetId): StoredBudget {
    const found = living(id, (one) => this.#books.budget(one)) ?? refuse(`There is no budget ${id}`, "unknown-budget");
    if (found.status !== "active") refuse(`${found.name} is closed`);
    return found;
  }
  /** One that a person made and that is no sub-slice. */
  #own(id: BudgetId, what: string): StoredBudget {
    const found = this.#active(id);
    if (found.kind === "system") refuse(`Unassigned cannot be ${what}`);
    if (found.parent !== null) refuse(`${found.name} is a sub-slice, which cannot be ${what}`);
    return found;
  }
  #hasSlices = (parent: BudgetId): boolean => this.#books.budgets().some((one) => one.parent === parent);

  /** Gives a budget a share, which Unassigned gains or loses. */
  #share({ id, share: before }: Pick<StoredBudget, "id" | "share">, given: number): void {
    const share = tenth(given);
    const rest = this.#books.budget(UNASSIGNED_BUDGET)!.share;
    this.#books.setShare(id, share, this.#now);
    if (share !== before) this.#books.setShare(UNASSIGNED_BUDGET, tenth(rest + before - share), this.#now);
  }
  #add(budget: Pick<StoredBudget, "kind" | "name"> & Partial<StoredBudget>): BudgetId {
    const id = `bdg_${ulid(this.#now)}`;
    this.#books.addBudget({
      status: "active", description: "", parent: null, priority: 0, share: 0, lends: true, neverBorrows: false, rules: NO_RULES, outcomes: null, githubUrl: null, threadGroup: null, estimateUsd: null, tasksTotal: null, tasksDone: null,
      autoCloseGrant: null, closeAuthorityFrom: null, mergedInto: null, closedAt: null, ...budget, id, createdAt: this.#now,
    });
    return id;
  }

  create({ share, rules = NO_RULES, ...rest }: NewBudget): BudgetId {
    if (share < 0 || share > 100) refuse(`The share of ${rest.name} must be between 0 and 100`);
    if (rest.kind !== "epic" && EPIC_ONLY.some((key) => rest[key] != null)) refuse(`${rest.name} is no epic, and only an epic has outcomes, a bet and tasks`);
    const id = this.#add({ ...rest, rules: normal(rules) });
    this.#share({ id, share: 0 }, share);
    return id;
  }

  update(of: BudgetId, { share, rules, ...patch }: BudgetPatch): void {
    const found = this.#active(of);
    if (found.parent !== null) refuse(`${found.name} is a sub-slice, and all of it is set at once`);
    if (found.kind === "system" && (share !== undefined || rules !== undefined || Object.keys(patch).some((key) => key !== "lends" && key !== "neverBorrows"))) refuse("Unassigned has what is left, so only whether it lends and borrows can be set");
    if (found.kind !== "epic" && EPIC_ONLY.some((key) => patch[key] != null)) refuse(`${found.name} is no epic, and only an epic has outcomes, a bet and tasks`);
    if (share !== undefined && (share < 0 || share > 100)) refuse(`The share of ${found.name} must be between 0 and 100`);
    this.#books.setBudget(found.id, { ...patch, ...(rules === undefined ? {} : { rules: normal(rules) }) });
    if (share !== undefined) this.#share(found, share);
  }

  /** Changes a share from now on. With `isSpared`, a cut lets what was used before go on counting by the larger share. */
  setShare(of: BudgetId, share: number, isSpared = false): void {
    const found = this.#own(of, "given a share");
    if (share < 0 || share > 100) refuse(`The share of ${found.name} must be between 0 and 100`);
    this.#share(found, share);
    if (isSpared && share > 0 && share < found.share) this.#books.spareCut({ id: `gf_${ulid(this.#now)}`, budget: found.id, at: this.#now, before: found.share, after: tenth(share) });
  }

  /** Sets what is kept back. Unassigned gains or loses it. */
  setReserve(percent: number): void {
    if (percent < 0 || percent > 100) refuse("The reserve must be between 0 and 100");
    const before = reserveOf(this.#books.budgets());
    this.#books.setShare(UNASSIGNED_BUDGET, tenth(this.#books.budget(UNASSIGNED_BUDGET)!.share + before - percent), this.#now);
  }

  convert(of: BudgetId, to: "ongoing" | "epic"): void {
    const found = this.#own(of, "converted");
    if (found.kind === to) return;
    this.#books.setBudget(found.id, { kind: to, ...(to === "ongoing" ? this.#noAuthority(found) : {}) });
  }
  /** From now on no authority from before closes it. A clock that was set back does not bring one back. */
  #noAuthority = ({ closeAuthorityFrom }: StoredBudget): Pick<StoredBudget, "autoCloseGrant" | "closeAuthorityFrom"> => ({ autoCloseGrant: null, closeAuthorityFrom: Math.max(this.#now, closeAuthorityFrom ?? 0) });

  /** Makes one budget a part of another. Whatever named the first leads to the second. */
  merge(of: BudgetId, into: BudgetId): void {
    const [ending, staying] = [this.#own(of, "merged"), this.#own(into, "merged with another")];
    if (ending.id === staying.id) refuse(`${ending.name} cannot become a part of itself`);
    if (this.#hasSlices(ending.id)) refuse(`${ending.name} has sub-slices, which have to go first`);
    const [one, other] = [staying.rules, ending.rules];
    if (one.operator !== null && other.operator !== null && one.operator !== other.operator) refuse(`${ending.name} is for ${other.operator} and ${staying.name} for ${one.operator}, and a budget is for one person`);
    const [own, ...groups] = unique([...groupsOf(staying), ...groupsOf(ending)]);
    const rules = normal({
      "work-types": [...one["work-types"], ...other["work-types"]],
      "thread-groups": groups,
      repos: [...one.repos, ...other.repos],
      projects: [...one.projects, ...other.projects],
      workspaces: [...one.workspaces, ...other.workspaces],
      operator: one.operator ?? other.operator,
    });
    this.#books.setBudget(staying.id, { rules, threadGroup: own ?? null });
    this.#books.setBudget(ending.id, { status: "merged", mergedInto: staying.id, autoCloseGrant: null, rules: NO_RULES, threadGroup: null });
    this.#books.setShare(ending.id, 0, this.#now);
    this.#books.setShare(staying.id, tenth(staying.share + ending.share), this.#now);
    this.#books.redirect(ending.id, staying.id);
  }

  /** Closes a budget. Its rules stay with it, because they say what counted in it until now. */
  close(of: BudgetId): void {
    const found = this.#own(of, "closed");
    this.#share(found, 0);
    this.#books.setBudget(found.id, { status: "closed", closedAt: this.#now, autoCloseGrant: null });
  }

  reopen(of: BudgetId, share: number): void {
    const found = this.#books.budget(of) ?? refuse(`There is no budget ${of}`, "unknown-budget");
    if (found.status !== "closed") refuse(`${found.name} is not closed`);
    if (share < 0 || share > 100) refuse(`The share of ${found.name} must be between 0 and 100`);
    this.#books.setBudget(found.id, { status: "active", closedAt: null, ...this.#noAuthority(found) });
    this.#share(found, share);
  }

  /** Takes a budget away for good. `hasUse` says whether anything that is kept counts in one. */
  delete(of: BudgetId, hasUse: (id: BudgetId) => boolean): void {
    const found = this.#books.budget(of) ?? refuse(`There is no budget ${of}`, "unknown-budget");
    if (found.kind === "system") refuse("Unassigned cannot be deleted");
    if (found.parent !== null) refuse(`${found.name} is a sub-slice`);
    if (found.status === "merged") refuse(`${found.name} is a part of another budget`);
    if (this.#hasSlices(found.id)) refuse(`${found.name} has sub-slices`);
    if (this.#books.budgets().some(({ mergedInto }) => mergedInto === found.id)) refuse(`Another budget became a part of ${found.name}`);
    if (this.#books.hasReservation(found.id)) refuse(`A time reservation is for ${found.name}`);
    if (this.#books.hasHistory(found.id) || hasUse(found.id)) refuse(`Work has counted in ${found.name}, so it can only be closed`);
    if (found.status === "active") this.#share(found, 0);
    this.#books.deleteBudget(found.id);
  }

  upsertSubSlice({ id, parent, name, share, rules, description = "", priority = 0 }: SubSlice): BudgetId {
    const within = this.#own(parent, "divided");
    if (within.kind !== "ongoing") refuse(`${within.name} is an epic, and only an ongoing budget has sub-slices`);
    if (share < 0 || share > 100) refuse(`The share of sub-slice ${name} must be between 0 and 100`);
    const all = { name, description, parent: within.id, priority, rules: { ...NO_RULES, ...places(rules) } };
    if (id === undefined) return this.#add({ kind: "ongoing", ...all, share: tenth(share), lends: false, neverBorrows: true });
    this.#slice(id);
    this.#books.setBudget(id, all);
    this.#books.setSliceShare(id, tenth(share));
    return id;
  }

  deleteSubSlice(id: BudgetId): void {
    const found = this.#slice(id);
    if (this.#books.hasReservation(id)) refuse(`A time reservation is for ${found.name}`);
    this.#books.deleteBudget(id);
  }
  #slice(id: BudgetId): StoredBudget {
    const found = this.#books.budget(id);
    if (found === null || found.parent === null) return refuse(`There is no sub-slice ${id}`, "unknown-budget");
    return found;
  }
}

/** Everything that is wrong with the budgets that there are, in words. */
export function problemsOf(budgets: readonly StoredBudget[], workTypes: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const active = budgets.filter(isShared);
  const byId = new Map(budgets.map((one) => [one.id, one]));
  const rest = active.find(({ kind }) => kind === "system")?.share ?? 0;
  if (rest < 0) problems.push(`The shares and the reserve come to ${tenth(100 - rest)}%, which is ${tenth(-rest)}% too much`);
  for (const { name, kind, share } of active) if (share < 0 && kind !== "system") problems.push(`The share of ${name} is below 0`);

  const covered = new Map<string, StoredBudget>();
  for (const budget of active) {
    const { name, kind, rules, githubUrl } = budget;
    const keys: (readonly [key: string, what: string])[] = [
      ...groupsOf(budget).map((group) => [`group ${group}`, "the same thread group"] as const),
      ...rules["work-types"].map((type) => [`type ${type}`, `the type of work ${type}`] as const),
      ...rules.repos.map((repo) => [`repo ${repo}`, `the repository ${repo}`] as const),
      ...rules.projects.map((place) => [`project ${projectKey(place)}`, "the same project"] as const),
      ...rules.workspaces.map((workspace) => [`workspace ${workspace}`, "the same environment"] as const),
      ...(rules.operator === null ? [] : [[`operator ${rules.operator}`, `the work of ${rules.operator}`] as const]),
    ];
    for (const [key, what] of keys) {
      const other = covered.getOrInsert(key, budget);
      if (other !== budget) problems.push(`${other.name} and ${name} both cover ${what}`);
    }
    if (kind === "epic" && rules["work-types"].length > 0) problems.push(`${name} is an epic, and only an ongoing budget covers a type of work`);
    if (kind === "epic" && rules.operator !== null) problems.push(`${name} is an epic, and only an ongoing budget is for a person`);
    for (const type of rules["work-types"]) if (!workTypes.has(type)) problems.push(`${name} covers the type of work ${type}, which is not on the list`);
    if (githubUrl !== null && !/^https:\/\/\S+$/u.test(githubUrl)) problems.push(`The GitHub address of ${name} does not begin with https://`);
  }
  const slices = Map.groupBy(budgets.filter(({ parent, status }) => parent !== null && status === "active"), ({ parent }) => parent!);
  for (const [parent, own] of slices) {
    const within = byId.get(parent)!;
    const sum = tenth(own.reduce((all, { share }) => all + share, 0));
    if (sum > 100) problems.push(`The sub-slices of ${within.name} come to ${sum}% of it`);
    if (within.kind === "epic") problems.push(`${within.name} has sub-slices, which an epic cannot have`);
    for (const { name, share, rules } of own) {
      if (share < 0 || share > 100) problems.push(`The share of sub-slice ${name} is outside 0 to 100`);
      if (rules.repos.length + rules.projects.length + rules.workspaces.length === 0) problems.push(`The sub-slice ${name} names no place`);
    }
  }
  return problems;
}
export const projectKey = ({ workspace, project }: ProjectPlace): string => JSON.stringify([workspace, project]);

/** Makes some changes together: all of them, or none when what they come to is not sound. */
export function change<Result>({ books }: Pick<Store, "books">, now: Seconds, work: (edit: Edit) => Result): Result {
  return books.transaction(() => {
    const result = work(new Edit(books, now));
    const problems = problemsOf(books.budgets(), new Set(books.workTypes().map(({ name }) => name)));
    if (problems.length > 0) throw new CannotApply(problems);
    return result;
  });
}
