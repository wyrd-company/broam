import type { BudgetId, Effect, NewBudget, Owner, PoolId, Refusal, Share, ShareChange, Source, WorkType } from "../interface/v0-2/http-api.generated.ts";
import { sourceKey, sourceOf, typeName, type Covers } from "../labels/labels.ts";
import { intervalAt, type Seconds } from "../pools/types.ts";
import { END, type Store } from "../store/store.ts";
import { budgetFor, epicsOf, isWhole, productOf, RESERVE, shareOf, sharesOf, sliceOn, takenFrom, UNASSIGNED, UNDIVIDED, withBudget, withoutBudget, withShare, type Division, type Note, type OutOfBounds, type Shares, type Target } from "./division.ts";

/** Everything that people set about budgets: how the week is divided, and what each budget covers. */
export interface Budgeting {
  readonly division: Division;
  readonly covers: Covers;
}
/** Puts a division and what its budgets cover together. Which budget a type of work counts in follows from that. */
const covered = (division: Division, covers: Covers): Budgeting => ({
  division: { ...division, types: new Map([...covers].flatMap(([key, budget]) => {
    const source = sourceOf(key);
    return source.kind === "work-type" ? [[source["work-type"], budget]] : [];
  })) },
  covers,
});

/** A changed budgeting, with what a person is told of it. */
export interface Changed extends Budgeting {
  /** The names of the settings that the person set, also those that stay as they were: what somebody saved last is theirs. */
  readonly named: readonly string[];
  readonly changes: readonly (Omit<Effect["changes"][number], "target"> & { readonly target: Target })[];
  readonly notes: readonly Note[];
}

/** What there is to divide and to cover. */
export interface There {
  /** The weekly pools, each with what a page calls it. */
  readonly pools: ReadonlyMap<PoolId, string>;
  /** The keys of every workspace, project and thread group. A type of work needs no setting up. */
  readonly sources: ReadonlySet<string>;
}

/** Stops a change that cannot be made, with what the person is told. Nothing of it is kept. */
export class Refused extends Error {
  readonly refusal: Refusal & { readonly problems?: readonly { readonly operation: number | null; readonly text: string }[] };
  constructor(
    code: Refusal["code"],
    message: string,
    extra?: Refusal["limit"] | { readonly problems?: readonly { readonly operation: number | null; readonly text: string }[] },
  ) {
    super(message);
    if (extra !== undefined && "problems" in extra) {
      this.refusal = { code, message, ...(extra.problems === undefined ? {} : { problems: extra.problems }) };
    } else if (extra !== undefined) {
      this.refusal = { code, message, limit: extra as NonNullable<Refusal["limit"]> };
    } else {
      this.refusal = { code, message };
    }
  }
}

const nameIn = ({ budgets }: Division, id: BudgetId): string => (id === UNASSIGNED ? "Unassigned" : budgets.get(id)!.name);

function outOfBounds(division: Division, { pools }: There, { code, limit }: OutOfBounds): Refused {
  const { target, pool, share } = limit;
  const [on, there] = pool === null ? ["", ""] : [` on ${pools.get(pool)}`, " there"];
  const from = takenFrom(division, target);
  return new Refused(code, code === "share-too-small" ? `At least ${share}%${on}: its epics have that${there}` : `At most ${share}%${on}: all ${nameIn(division, from)} has${there}`, limit);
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
    if (share === null && pool === null) throw new Refused("invalid-call", "A share for every provider has to be a number.");
    const outcome = withShare(division, target, pool, share);
    if ("code" in outcome) throw outOfBounds(division, there, outcome);
    made.push({ change, from: shareOf(division, target, pool), to: shareOf(outcome.division, target, pool) });
    division = outcome.division;
    if (pool !== null) notes.delete(noteKey(target, pool));
    for (const note of outcome.notes) notes.set(noteKey(note.target, note.pool), note);
  }
  return { division, covers: before.covers, named: made.map(({ change: { target, pool } }) => shareName(target, pool)), changes: made.map(({ change, from, to }) => ({ target: change.target, pool: change.pool, from, to, left: leftFor(division, change) })), notes: toldOf(division, notes, there) };
}

const noteKey = (target: Target, pool: PoolId): string => JSON.stringify([target, pool]);
/** What is left to say once every change is made. A later one can have changed what an earlier one came to. */
const toldOf = (division: Division, notes: ReadonlyMap<string, Note>, { pools }: There): Note[] =>
  [...notes.values()].map((note) => ({ ...note, share: shareOf(division, note.target, note.pool)! })).filter(({ target, pool, share }) => pools.has(pool) && share !== sharesOf(division, target)?.share);

function leftFor(division: Division, { target, pool }: { readonly target: Target; readonly pool: PoolId | null }): Effect["changes"][number]["left"] {
  const from = takenFrom(division, target);
  return { budget: { id: from, name: nameIn(division, from) }, share: sliceOn(division, from, pool) };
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
  const covers = covering(before.covers, budget, wanted.covers, there);
  const switched = switchedTo(own.division, budget, wanted);
  const next = covered({ ...switched, caps: withoutCaps(switched, wanted.covers) }, covers);
  refuseCovers(next, budget);
  const notes = new Map([...(reserve?.notes ?? []), ...outcome.notes].map((note) => [noteKey(note.target, note.pool), note]));
  for (const { pool } of wanted.exceptions ?? []) notes.delete(noteKey(target, pool));
  const set = [...(reserve?.changes ?? []), { target, pool: null, from: null, to: shareOf(own.division, target, null) }, ...own.changes];
  return {
    budget,
    ...next,
    // What was set of a budget with this ID that is gone is not this one's.
    named: [...(reserve?.named ?? []), shareName(target, null), `${KEEPS}${budget}`, `${NEVER_BORROWS}${budget}`, `${GONE}${budget}`, `${COVERS}${budget}`, ...(budget.includes("/") ? [END(budget)] : []), ...own.named, ...wanted.covers.map((source) => `${COVER}${sourceKey(source)}`)],
    changes: set.map((change) => ({ ...change, left: leftFor(own.division, change) })),
    notes: [...toldOf(own.division, notes, there), ...own.notes],
  };
}

/** Gives a budget exactly these sources. What another covers exactly moves from that one. */
function covering(before: Covers, budget: BudgetId, sources: readonly Source[], { sources: known }: There): Covers {
  const covers = new Map([...before].filter(([, by]) => by !== budget));
  for (const key of sources.map(sourceKey)) {
    if (sourceOf(key).kind !== "work-type" && !known.has(key) && before.get(key) !== budget) throw new Refused("not-found", "Something that the budget is to cover is not there any more.");
    covers.set(key, budget);
  }
  return covers;
}

/** Refuses what a budget would cover when that does not go together. */
function refuseCovers({ division, covers }: Budgeting, budget: BudgetId): void {
  const product = productOf(division, budget);
  for (const one of product === null ? [budget] : [budget, product]) {
    const problem = problemWith({ division, covers }, one);
    if (problem !== null) throw new Refused("cannot-cover", problem);
  }
}

/** Why a budget cannot cover what it does, or `null`. One for types of work covers nothing else, and is no epic's and has none. */
function problemWith({ division, covers }: Budgeting, budget: BudgetId): string | null {
  const own = [...covers].filter(([, by]) => by === budget).map(([key]) => sourceOf(key));
  if (!own.some(({ kind }) => kind === "work-type")) return null;
  const { name } = division.budgets.get(budget)!;
  if (own.some(({ kind }) => kind !== "work-type")) return `${name} can cover types of work, or environments, projects and thread groups, and not both.`;
  if (budget.includes("/")) return `${name} is an epic's budget, which covers no types of work.`;
  return epicsOf(division, budget).length > 0 ? `${name} covers types of work, so no epic can be a part of it.` : null;
}

/** What the form of a budget sets beside its name and what it covers. What is left out stays as it is. */
interface Form {
  readonly share?: Share;
  readonly lends?: boolean;
  readonly "never-borrows"?: boolean;
}

/** Sets what a budget is called, what it covers and the rest of its form. Covering a type of work ends the old limit that this has. */
export function withEditedBudget(before: Budgeting, budget: BudgetId, name: string, sources: readonly Source[], there: There, { share, ...switches }: Form = {}): Changed {
  if (!before.division.budgets.has(budget)) throw new Refused("not-found", "There is no such budget any more.");
  const own = withShares(before, share === undefined ? [] : [{ target: { kind: "budget", budget }, pool: null, share }], there);
  const division = switchedTo(own.division, budget, switches);
  const next = covered({ ...division, budgets: new Map(division.budgets).set(budget, { ...division.budgets.get(budget)!, name: named(name) }), caps: withoutCaps(division, sources) }, covering(before.covers, budget, sources, there));
  refuseCovers(next, budget);
  return { ...own, ...next, named: [...own.named, ...switchesOf(budget, switches), `${BUDGET}${budget}`, `${COVERS}${budget}`, ...sources.map((source) => `${COVER}${sourceKey(source)}`)] };
}

/** Sets whether a budget lends and whether it borrows. */
export function withLending({ division, covers }: Budgeting, budget: BudgetId, switches: Omit<Form, "share">): Pick<Changed, "division" | "covers" | "named"> {
  if (budget !== UNASSIGNED && !division.budgets.has(budget)) throw new Refused("not-found", "There is no such budget any more.");
  return { division: switchedTo(division, budget, switches), covers, named: switchesOf(budget, switches) };
}
function switchedTo(division: Division, budget: BudgetId, { lends, "never-borrows": neverBorrows }: Omit<Form, "share">): Division {
  const without = (all: ReadonlySet<BudgetId>, isIn: boolean | undefined): ReadonlySet<BudgetId> => (isIn === undefined ? all : new Set([...all].filter((one) => one !== budget).concat(isIn ? [budget] : [])));
  return { ...division, keeps: without(division.keeps, lends === undefined ? undefined : !lends), neverBorrows: without(division.neverBorrows, neverBorrows) };
}
const switchesOf = (budget: BudgetId, { lends, "never-borrows": neverBorrows }: Omit<Form, "share">): string[] => [...(lends === undefined ? [] : [`${KEEPS}${budget}`]), ...(neverBorrows === undefined ? [] : [`${NEVER_BORROWS}${budget}`])];

/** The limits by type of work that are left once a budget covers some of the types. */
function withoutCaps({ caps }: Division, sources: readonly Source[]): Division["caps"] {
  const types = new Set(sources.flatMap((source) => (source.kind === "work-type" ? [source["work-type"]] : [])));
  return new Map([...caps].filter(([type]) => !types.has(type)));
}
/** Ends a limit by type of work from before 0.2.0. Nothing else can be done with one. */
export function withoutLimit({ division, covers }: Budgeting, type: WorkType): Budgeting {
  if (!division.caps.has(type)) throw new Refused("not-found", "This limit has ended already.");
  return { division: { ...division, caps: withoutCaps(division, [{ kind: "work-type", "work-type": type }]) }, covers };
}

/** What an owner was charged until now stays where its share went. From this interval on its work can count by its type. */
const goneFrom = (division: Division, owner: Owner, now: Seconds): Division => (budgetFor(division, { owner }) === UNASSIGNED ? { ...division, gone: new Map(division.gone).set(owner, intervalAt(now)) } : division);

/** Takes a budget away, with what it covers. `into` is the budget that what it was charged counts in from now on. */
export function withoutOne({ division, covers }: Budgeting, budget: BudgetId, now: Seconds): Pick<Changed, "division" | "covers" | "named"> & { readonly into: BudgetId } {
  if (!division.budgets.has(budget)) throw new Refused("not-found", "There is no such budget any more.");
  const next = goneFrom(withoutBudget(division, budget), budget, now);
  return { ...covered(next, new Map([...covers].filter(([, by]) => by !== budget))), named: [`${GONE}${budget}`], into: budgetFor(next, { owner: budget }) };
}

/** A budget has an epic go on that was finished, and has everything that its owner was charged. */
function goingOn(division: Division, owner: BudgetId): Division {
  const [finished, gone] = [new Set(division.finished), new Map(division.gone)];
  finished.delete(owner);
  gone.delete(owner);
  return { ...division, finished, gone };
}

/** Finishes an epic. Its share goes back to where it was taken from, and it stays the owner of what it covers. */
export function withFinished({ division, covers }: Budgeting, epic: Owner, now: Seconds): Pick<Changed, "division" | "covers" | "named"> & { readonly into: BudgetId } {
  const hasShare = division.budgets.has(epic);
  const next = hasShare ? goneFrom(withoutBudget(division, epic), epic, now) : division;
  return { division: { ...next, finished: new Set(next.finished).add(epic) }, covers, named: [END(epic), ...(hasShare ? [`${GONE}${epic}`] : [])], into: budgetFor(next, { owner: epic }) };
}

/** Takes a workspace and its projects out of what every budget covers. */
export function withoutWorkspace({ division, covers }: Budgeting, workspace: string): Budgeting {
  return {
    division,
    covers: new Map([...covers].filter(([key]) => {
      const source = sourceOf(key);
      return !("workspace" in source) || source.workspace !== workspace;
    })),
  };
}

/** Why something cannot be put back that no longer fits. */
export const NO_ROOM = "It does not fit any more. Something newer took what it would need.";

/** Why some budgeting cannot be, for a person who would bring it back, or `null` for one that is sound: everything fits, every source is covered by a budget that is there and may cover it or by an epic that is finished, no type of work has a budget and an old limit, and every workspace or project source belongs to a joined workspace when checked. */
export function unsound({ division, covers }: Budgeting, isJoined?: (workspace: string) => boolean): string | null {
  for (const [type, budget] of division.types) if (division.caps.has(type)) return `${typeName(type)} cannot have its old limit beside the budget ${division.budgets.get(budget)?.name ?? budget}, which covers it. Undo the newer change first.`;
  const isSound = isWhole(division) && [...division.budgets.keys()].every((budget) => problemWith({ division, covers }, budget) === null) && [...covers.entries()].every(([key, budget]) => {
    if (!division.budgets.has(budget) && !division.finished.has(budget)) return false;
    if (isJoined === undefined) return true;
    const source = sourceOf(key);
    return !("workspace" in source) || isJoined(source.workspace);
  });
  return isSound ? null : NO_ROOM;
}
export const isSound = (...given: Parameters<typeof unsound>): boolean => unsound(...given) === null;

// What is set, as the store keeps it: each thing that can be changed and undone by itself under a name of its own.

const BUDGET = "budget:";
const SHARE = "share:";
const COVER = "cover:";
/** Each budget's cover list as a whole, because a person saves the whole list at once. */
const COVERS = "covers:";
const CAP = "cap:";
const KEEPS = "keeps:";
const NEVER_BORROWS = "never-borrows:";
/** From which interval on the work of an owner whose share went to Unassigned can count by its type. */
const GONE = "gone:";
const shareName = (target: Target, pool: PoolId | null): string => `${SHARE}${target.kind === "reserve" ? "reserve" : `${BUDGET}${target.budget}`}${pool === null ? "" : `@${pool}`}`;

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
  for (const budget of division.neverBorrows) settings.set(`${NEVER_BORROWS}${budget}`, true);
  for (const [owner, from] of division.gone) settings.set(`${GONE}${owner}`, from);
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
  const isThere = (budget: BudgetId): boolean => budget === UNASSIGNED || ids.includes(budget);
  return covered(
    {
      reserve: sharesFor("reserve", UNDIVIDED.reserve.share),
      budgets: new Map(ids.map((id) => [id, { name: settings.get(`${BUDGET}${id}`) as string, ...sharesFor(`${BUDGET}${id}`) }])),
      caps: new Map(under(`${SHARE}${CAP}`).map((type) => [type, sharesFor(`${CAP}${type}`)])),
      types: new Map(),
      keeps: new Set(under(KEEPS).filter(isThere)),
      neverBorrows: new Set(under(NEVER_BORROWS).filter(isThere)),
      gone: new Map(under(GONE).map((owner) => [owner, settings.get(`${GONE}${owner}`) as Seconds])),
      finished: new Set(under(END("")).filter((epic) => settings.get(END(epic)) === "finished")),
    },
    new Map([...settings].filter(([name]) => name.startsWith(COVER)).map(([name, budget]) => [name.slice(COVER.length), budget as BudgetId])),
  );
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
