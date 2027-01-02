import { CannotApply } from "../budgets/catalog.ts";
import { ulid } from "../budgets/ids.ts";
import type { Warning, WorkType } from "../interface/http-api.generated.ts";
import type { Seconds } from "../pools/types.ts";
import type { Books } from "../store/books.ts";

// The list of types of work that operators keep.

/** What agents call the steps of any work. They are kept for the report and lead to no budget, unless an operator has one of them on the list. */
export const STEPS: ReadonlySet<string> = new Set(["building", "review", "orchestration"]);

export const workTypeNames = (books: Books): ReadonlySet<WorkType> => new Set(books.workTypes().map(({ name }) => name));

const inWords = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
/** What whoever named a type is told when it is not on the list, or `null` when it is. */
export function unknownType(name: WorkType, known: ReadonlySet<WorkType>): Warning | null {
  if (known.has(name)) return null;
  return { kind: "unknown-work-type", text: `Broam has no work type "${name}". It has ${known.size === 0 ? "none" : inWords([...known].sort())}.` };
}

const refuse = (problem: string): never => {
  throw new CannotApply([problem]);
};

/** Changes the list. Call it in the same transaction as what is changed with it, as `change` of the budgets makes one. */
export class WorkTypeEdit {
  readonly #books: Books;
  readonly #now: Seconds;

  constructor(books: Books, now: Seconds) {
    this.#books = books;
    this.#now = now;
  }

  #isThere = (name: WorkType): boolean => workTypeNames(this.#books).has(name);
  #known(name: WorkType): void {
    if (!this.#isThere(name)) refuse(`There is no type of work ${name}`);
  }
  /** An old limit holds the threads of its type until an operator ends it, so its type cannot go before it. */
  #isFree(name: WorkType): void {
    if (this.#books.hasOldLimit(name)) refuse(`The type of work ${name} still has a limit from Broam 0.1, which has to end first`);
  }
  /** Gives everything that has a type another one. */
  #follow(before: WorkType, after: WorkType): void {
    this.#books.relabel(before, after);
    for (const { id, rules } of this.#books.budgets()) {
      if (rules["work-types"].includes(before)) this.#books.setBudget(id, { rules: { ...rules, "work-types": [...new Set(rules["work-types"].map((type) => (type === before ? after : type)))] } });
    }
  }

  /** Adds a type, or changes the one that is called `of` now. Who saves one has looked at it. */
  upsert({ of, name, description }: { readonly of?: WorkType; readonly name: WorkType; readonly description?: string }): void {
    if (of === undefined) {
      if (this.#isThere(name)) refuse(`There is a type of work ${name} already`);
      this.#books.addWorkType(`wt_${ulid(this.#now)}`, name, description ?? "", this.#now);
      return;
    }
    this.#known(of);
    if (of !== name) {
      if (this.#isThere(name)) refuse(`There is a type of work ${name} already, so ${of} can only be merged into it`);
      this.#follow(of, name);
      this.#books.renameOldLimit(of, name);
    }
    this.#books.setWorkType(of, name, description ?? null);
  }

  merge(ending: WorkType, staying: WorkType): void {
    for (const name of [ending, staying]) this.#known(name);
    if (ending === staying) refuse(`${ending} cannot become a part of itself`);
    this.#isFree(ending);
    this.#follow(ending, staying);
    this.#books.archiveWorkType(ending, this.#now);
  }

  delete(name: WorkType): void {
    this.#known(name);
    this.#isFree(name);
    const covering = this.#books.budgets().find(({ status, rules }) => status === "active" && rules["work-types"].includes(name));
    if (covering !== undefined) refuse(`${covering.name} covers the type of work ${name}`);
    this.#books.archiveWorkType(name, this.#now);
  }
}
