import type { BudgetId, Effect, NewBudget, Owner, PoolId, Refusal, Share, ShareChange, ShareTarget, Source } from "../interface/http-api.generated.ts";
import { sourceKey, sourceOf, type Covers } from "../labels/labels.ts";
import type { Seconds } from "../pools/types.ts";
import { END, type Store } from "../store/store.ts";
import { budgetFor, isWhole, RESERVE, shareOf, sharesOf, sliceOn, takenFrom, UNASSIGNED, UNDIVIDED, withBudget, withoutBudget, withShare, type Division, type Note, type OutOfBounds, type Shares } from "./division.ts";

/** Everything that people set about budgets: how the week is divided, and what each budget covers. */
export interface Budgeting {
  readonly division: Division;
  readonly covers: Covers;
}
/** A changed budgeting, with what a person is told of it. */
export interface Changed extends Budgeting {
  /** The names of the settings that the person set, also those that stay as they were: what somebody saved last is theirs. */
  readonly named: readonly string[];
  readonly changes: Effect["changes"];
  readonly notes: readonly Note[];
}

/** What there is to divide and to cover. */
export interface There {
  /** The weekly pools, each with what a page calls it. */
  readonly pools: ReadonlyMap<PoolId, string>;
  /** The keys of every source. */
  readonly sources: ReadonlySet<string>;
}

/** Stops a change that cannot be made, with what the person is told. Nothing of it is kept. */
export class Refused extends Error {
  readonly refusal: Refusal;
  constructor(code: Refusal["code"], message: string, limit?: Refusal["limit"]) {
    super(message);
    this.refusal = { code, message, ...(limit === undefined ? {} : { limit }) };
  }
}

const nameIn = ({ budgets }: Division, id: BudgetId): string => (id === UNASSIGNED ? "Unassigned" : budgets.get(id)!.name);

function outOfBounds(division: Division, { pools }: There, { code, limit }: OutOfBounds): Refused {
  const { target, pool, share } = limit;
  const [on, there] = pool === null ? ["", ""] : [` on ${pools.get(pool)}`, " there"];
  const from = takenFrom(division, target);
  return new Refused(code, code === "share-too-small" ? `At least ${share}%${on}: its epics have that${there}` : `At most ${share}%${on}${from === null ? "" : `: all ${nameIn(division, from)} has${there}`}`, limit);
}

/** Sets some shares, in their order, or none of them. */
export function withShares(before: Budgeting, wanted: readonly ShareChange[], there: There): Changed {
  let { division } = before;
  const made: { readonly change: ShareChange; readonly from: Share | null; readonly to: Share | null }[] = [];
  const notes = new Map<string, Note>();
  for (const change of wanted) {
    const { target, pool, share } = change;
    if (pool !== null && !there.pools.has(pool)) throw new Refused("not-found", `There is no weekly limit ${pool}.`);
    if (target.kind === "budget" && target.budget === UNASSIGNED) throw new Refused("invalid-call", "Unassigned has what is left. Change what it is taken from.");
    if (target.kind === "budget" && !division.budgets.has(target.budget)) throw new Refused("not-found", "There is no such budget any more.");
    if (share === null && pool === null && target.kind !== "type-cap") throw new Refused("invalid-call", "A share for every provider has to be a number.");
    const outcome = withShare(division, target, pool, share);
    if ("code" in outcome) throw outOfBounds(division, there, outcome);
    made.push({ change, from: shareOf(division, target, pool), to: shareOf(outcome.division, target, pool) });
    division = outcome.division;
    if (pool !== null) notes.delete(noteKey(target, pool));
    for (const note of outcome.notes) notes.set(noteKey(note.target, note.pool), note);
  }
  return { division, covers: before.covers, named: wanted.map(({ target, pool }) => shareName(target, pool)), changes: made.map(({ change, from, to }) => ({ target: change.target, pool: change.pool, from, to, left: leftFor(division, change) })), notes: toldOf(division, notes, there) };
}

const noteKey = (target: ShareTarget, pool: PoolId): string => JSON.stringify([target, pool]);
/** What is left to say once every change is made. A later one can have changed what an earlier one came to. */
const toldOf = (division: Division, notes: ReadonlyMap<string, Note>, { pools }: There): Note[] =>
  [...notes.values()].map((note) => ({ ...note, share: shareOf(division, note.target, note.pool)! })).filter(({ target, pool, share }) => pools.has(pool) && share !== sharesOf(division, target)?.share);

function leftFor(division: Division, { target, pool }: Pick<ShareChange, "target" | "pool">): Effect["changes"][number]["left"] {
  const from = takenFrom(division, target);
  return from === null ? null : { budget: { id: from, name: nameIn(division, from) }, share: sliceOn(division, from, pool) };
}

function named(name: string): string {
  if (name.trim() === "") throw new Refused("invalid-call", "The budget needs a name.");
  return name.trim();
}

/** Lower case, with hyphens for everything between letters and digits. */
const slugOf = (name: string): string => name.normalize("NFKD").replaceAll(/\p{M}/gu, "").toLowerCase().replaceAll(/[^a-z0-9]+/gu, "-").slice(0, 100).replaceAll(/^-|-$/gu, "");

/** The ID of a budget to come: the owner that it is for, or one made from its name. */
function idOf({ division }: Budgeting, { name, product, owner }: NewBudget): BudgetId {
  if (owner !== undefined) return owner;
  if (product !== null && (!division.budgets.has(product) || product.includes("/"))) throw new Refused("not-found", "There is no such product any more.");
  const inside = product === null ? "" : `${product}/`;
  const slug = slugOf(name);
  if (slug !== "") return `${inside}${slug}`;
  // A name without a Latin letter or a digit says nothing that a path can hold.
  for (let number = 1; ; number++) if (!division.budgets.has(`${inside}budget-${number}`)) return `${inside}budget-${number}`;
}

/** Gives an owner a budget with what it covers. */
export function withNewBudget(before: Budgeting, wanted: NewBudget, there: There): Changed & { readonly budget: BudgetId } {
  const budget = idOf(before, wanted);
  if (budget === UNASSIGNED || before.division.budgets.has(budget)) throw new Refused("budget-exists", `There is a budget ${nameIn(before.division, budget)} already.`);
  const target = { kind: "budget", budget } as const;
  const reserve = wanted.reserve === undefined ? null : withShares(before, [{ target: RESERVE, pool: null, share: wanted.reserve }], there);
  const outcome = withBudget(goingOn((reserve ?? before).division, budget), budget, named(wanted.name), wanted.share);
  if ("code" in outcome) throw outOfBounds((reserve ?? before).division, there, outcome);
  const own = withShares({ ...before, division: outcome.division }, (wanted.exceptions ?? []).map(({ pool, share }) => ({ target, pool, share })), there);
  const notes = new Map([...(reserve?.notes ?? []), ...outcome.notes].map((note) => [noteKey(note.target, note.pool), note]));
  for (const { pool } of wanted.exceptions ?? []) notes.delete(noteKey(target, pool));
  const set = [...(reserve?.changes ?? []), { target, pool: null, from: null, to: shareOf(own.division, target, null) }, ...own.changes];
  return {
    budget,
    division: own.division,
    covers: covering(before.covers, budget, wanted.covers, there),
    // What was set of a budget with this ID that is gone is not this one's.
    named: [...(reserve?.named ?? []), shareName(target, null), `${KEEPS}${budget}`, `${COVERS}${budget}`, ...(budget.includes("/") ? [END(budget)] : []), ...own.named, ...wanted.covers.map((source) => `${COVER}${sourceKey(source)}`)],
    changes: set.map((change) => ({ ...change, left: leftFor(own.division, change) })),
    notes: [...toldOf(own.division, notes, there), ...own.notes],
  };
}

/** Gives a budget exactly these sources. What another covers exactly moves from that one. */
function covering(before: Covers, budget: BudgetId, sources: readonly Source[], { sources: known }: There): Covers {
  const covers = new Map([...before].filter(([, by]) => by !== budget));
  for (const key of sources.map(sourceKey)) {
    if (!known.has(key) && before.get(key) !== budget) throw new Refused("not-found", "Something that the budget is to cover is not there any more.");
    covers.set(key, budget);
  }
  return covers;
}

/** Sets what a budget is called and what it covers. */
export function withEditedBudget({ division, covers }: Budgeting, budget: BudgetId, name: string, sources: readonly Source[], there: There): Pick<Changed, "division" | "covers" | "named"> {
  const own = division.budgets.get(budget);
  if (own === undefined) throw new Refused("not-found", "There is no such budget any more.");
  return { division: { ...division, budgets: new Map(division.budgets).set(budget, { ...own, name: named(name) }) }, covers: covering(covers, budget, sources, there), named: [`${BUDGET}${budget}`, `${COVERS}${budget}`, ...sources.map((source) => `${COVER}${sourceKey(source)}`)] };
}

/** Has a budget keep its share, or lend what it is not on course to use. */
export function withLending({ division, covers }: Budgeting, budget: BudgetId, lends: boolean): Pick<Changed, "division" | "covers" | "named"> {
  if (budget !== UNASSIGNED && !division.budgets.has(budget)) throw new Refused("not-found", "There is no such budget any more.");
  const keeps = new Set(division.keeps);
  if (lends) keeps.delete(budget);
  else keeps.add(budget);
  return { division: { ...division, keeps }, covers, named: [`${KEEPS}${budget}`] };
}

/** Takes a budget away, with what it covers. `into` is the budget that what it was charged counts in from now on. */
export function withoutOne({ division, covers }: Budgeting, budget: BudgetId): Budgeting & { readonly into: BudgetId } {
  if (!division.budgets.has(budget)) throw new Refused("not-found", "There is no such budget any more.");
  const next = withoutBudget(division, budget);
  return { division: next, covers: new Map([...covers].filter(([, by]) => by !== budget)), into: budgetFor(next, budget) };
}

/** A budget has an epic go on that was finished. */
function goingOn(division: Division, epic: BudgetId): Division {
  const finished = new Set(division.finished);
  finished.delete(epic);
  return { ...division, finished };
}

/** Finishes an epic. Its share goes back to where it was taken from, and it stays the owner of what it covers. */
export function withFinished({ division, covers }: Budgeting, epic: Owner): Pick<Changed, "division" | "covers" | "named"> & { readonly into: BudgetId } {
  const next = division.budgets.has(epic) ? withoutBudget(division, epic) : division;
  return { division: { ...next, finished: new Set(next.finished).add(epic) }, covers, named: [END(epic)], into: budgetFor(next, epic) };
}

/** Takes a workspace and its projects out of what every budget covers. */
export function withoutWorkspace({ division, covers }: Budgeting, workspace: string): Budgeting {
  return {
    division,
    covers: new Map([...covers].filter(([key]) => {
      const source = sourceOf(key);
      return source.kind === "thread-group" || source.workspace !== workspace;
    })),
  };
}

/** Whether everything fits, every source is covered by a budget that is there or by an epic that is finished, and every workspace or project source belongs to a joined workspace when checked. */
export function isSound({ division, covers }: Budgeting, isJoined?: (workspace: string) => boolean): boolean {
  return isWhole(division) && [...covers.entries()].every(([key, budget]) => {
    if (!division.budgets.has(budget) && !division.finished.has(budget)) return false;
    if (isJoined === undefined) return true;
    const source = sourceOf(key);
    return source.kind === "thread-group" || isJoined(source.workspace);
  });
}

// What is set, as the store keeps it: each thing that can be changed and undone by itself under a name of its own.

const BUDGET = "budget:";
const SHARE = "share:";
const COVER = "cover:";
/** Each budget's cover list as a whole, because a person saves the whole list at once. */
const COVERS = "covers:";
const CAP = "cap:";
const KEEPS = "keeps:";
const shareName = (target: ShareTarget, pool: PoolId | null): string => `${SHARE}${target.kind === "reserve" ? "reserve" : target.kind === "budget" ? `${BUDGET}${target.budget}` : `${CAP}${target["work-type"]}`}${pool === null ? "" : `@${pool}`}`;

function settingsOf({ division, covers }: Budgeting): Map<string, unknown> {
  const settings = new Map<string, unknown>();
  const share = (target: string, { share: common, only }: Shares): void => {
    settings.set(`${SHARE}${target}`, common);
    for (const [pool, there] of only) settings.set(`${SHARE}${target}@${pool}`, there);
  };
  for (const [id, budget] of division.budgets) {
    settings.set(`${BUDGET}${id}`, budget.name);
    settings.set(`${COVERS}${id}`, [...covers].filter(([, by]) => by === id).map(([key]) => key).sort());
    share(`${BUDGET}${id}`, budget);
  }
  share("reserve", division.reserve);
  for (const [type, cap] of division.caps) share(`${CAP}${type}`, cap);
  for (const [key, budget] of covers) settings.set(`${COVER}${key}`, budget);
  for (const budget of division.keeps) settings.set(`${KEEPS}${budget}`, true);
  for (const epic of division.finished) settings.set(END(epic), "finished");
  return settings;
}

function budgetingFrom(settings: ReadonlyMap<string, unknown>): Budgeting {
  const only = new Map<string, Map<PoolId, Share>>();
  for (const [name, share] of settings) {
    const at = name.startsWith(SHARE) ? name.indexOf("@") : -1;
    if (at !== -1) only.getOrInsertComputed(name.slice(SHARE.length, at), () => new Map()).set(name.slice(at + 1), share as Share);
  }
  const sharesFor = (target: string, unset = 0): Shares => ({ share: (settings.get(`${SHARE}${target}`) as Share | undefined) ?? unset, only: only.get(target) ?? new Map() });
  const under = (prefix: string): string[] => [...settings.keys()].filter((name) => name.startsWith(prefix) && !name.includes("@")).map((name) => name.slice(prefix.length));
  const ids = under(BUDGET);
  return {
    division: {
      reserve: sharesFor("reserve", UNDIVIDED.reserve.share),
      budgets: new Map(ids.map((id) => [id, { name: settings.get(`${BUDGET}${id}`) as string, ...sharesFor(`${BUDGET}${id}`) }])),
      caps: new Map(under(`${SHARE}${CAP}`).map((type) => [type, sharesFor(`${CAP}${type}`)])),
      keeps: new Set(under(KEEPS).filter((budget) => budget === UNASSIGNED || ids.includes(budget))),
      finished: new Set(under(END("")).filter((epic) => settings.get(END(epic)) === "finished")),
    },
    covers: new Map([...settings].filter(([name]) => name.startsWith(COVER)).map(([name, budget]) => [name.slice(COVER.length), budget as BudgetId])),
  };
}

/** The changes that say what a budget covers. What they say holds for the present period from its start. */
export const COVERING = ["budget.add", "budget.edit"];

/** The budgeting as it is kept. */
export class Budgets {
  readonly #store: Pick<Store, "settings" | "firstLimit">;
  constructor(store: Pick<Store, "settings" | "firstLimit">) {
    this.#store = store;
  }

  now(): Budgeting {
    return budgetingFrom(this.#store.settings());
  }

  /** Since when people have set limits, or `null` while nobody has. */
  limitedSince(): Seconds | null {
    return this.#store.firstLimit();
  }

  /** What has to be set to come to a changed budgeting: what the person named, and what else differs. What goes is `null`. */
  settingsFor(changed: Budgeting & { readonly named?: readonly string[] }): Map<string, unknown> {
    const before = settingsOf(this.now());
    const after = settingsOf(changed);
    const named = new Set(changed.named);
    return new Map([...new Set([...before.keys(), ...after.keys(), ...named])].filter((name) => named.has(name) || JSON.stringify(before.get(name)) !== JSON.stringify(after.get(name))).map((name) => [name, after.get(name) ?? null]));
  }
}
