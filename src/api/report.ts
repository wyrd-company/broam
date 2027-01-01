import { UNASSIGNED } from "../budgets/division.ts";
import { roundedParts, tenth } from "../budgets/tenths.ts";
import { typeName } from "../decisions/decisions.ts";
import type { After, FinishedWeek, Report, ReportPayload, ReportRow, UsedByPool, WorkType } from "../interface/http-api.generated.ts";
import { insideOf, kindOf, type Corrections } from "../pools/limits.ts";
import type { Pool } from "../pools/pools.ts";
import type { Seconds } from "../pools/types.ts";
import type { FinishedPeriod, Store } from "../store/store.ts";
import { poolRefOf } from "./overrides.ts";
import { inParts, list } from "./parts.ts";
import { time, timeOrNull } from "./words.ts";

/** How many finished weeks a page has of each pool. */
const WEEKS = 6;
type By = ReportPayload["by"];
type Weeks = Pick<Store, "lastPeriods" | "chargedIn" | "stoodIn">;

export interface Known {
  readonly now: Seconds;
  readonly caller: string;
  readonly xolotlSilentSince: Seconds | null;
  readonly pools: readonly Pick<Pool, "id" | "limit" | "state">[];
  readonly corrections: Corrections;
  readonly store: Weeks;
}

/** The last finished weeks of each pool, with what each was settled with. */
export function report({ now, caller, xolotlSilentSince, pools, corrections, store }: Known, by: By, after: After | undefined): Report {
  const limits = pools.map(({ limit }) => limit);
  const own = pools.filter(({ limit }) => kindOf(limit) === "weekly" && insideOf(limit, limits, corrections) === null);
  const beside = { at: time(now), caller, "xolotl-silent-since": timeOrNull(xolotlSilentSince) };
  const views = own.map(({ limit, state }): Report["pools"][number] => ({ pool: poolRefOf(limit), "resets-at": timeOrNull(state?.present?.resetsAt ?? null), weeks: store.lastPeriods(limit, WEEKS).map((week) => weekView(store, week, by)) }));
  return { ...beside, ...inParts({ pools: list(views, ({ pool }) => pool.id) }, after, beside) };
}

/** One kind of use in a week, before it is rounded. `inside` is the row whose use includes it. What is not known is `null`. */
type Part = Pick<ReportRow, "kind" | "id" | "name"> & { readonly inside: string | null; readonly used: number } & Readonly<Record<"extra" | "share" | "borrowed" | "lent" | "expired", number | null>>;
const NO_SHARE = { share: null, borrowed: null, lent: null, expired: null } as const;

function weekView(store: Weeks, week: FinishedPeriod, by: By): FinishedWeek {
  const { start, end, used, before, outside, reserve, reserveLeft } = week;
  const parts = by === "budgets" ? (reserve === null ? ownersOf : budgetsOf)(store, week) : by === "work-types" ? typesOf(store, week) : peopleOf(store, week);
  // All of it is rounded together, so that it adds up to what the provider said.
  const rounded = roundedParts(used, [...parts.map((part) => part.used), outside ?? 0, before]);
  const [elsewhere, earlier] = rounded.slice(parts.length);
  // What is a part of its use is never shown as more than that, which can have been rounded down.
  const partOf = (used: number, part: number | null): number | null => (part === null ? null : Math.min(used, tenth(part)));
  const own = parts.map((part, index) => ({ ...part, used: rounded[index]!, extra: partOf(rounded[index]!, part.extra), borrowed: partOf(rounded[index]!, part.borrowed) }));
  const rows = own.map((part): ReportRow => {
    const all = [part, ...own.filter(({ inside }) => inside === part.id && inside !== null)];
    const sumOf = (name: "extra" | "share" | "borrowed" | "lent" | "expired"): number | null => (all.some((one) => one[name] === null) ? null : tenth(all.reduce((sum, one) => sum + one[name]!, 0)));
    return { kind: part.kind, id: part.id, name: part.name, product: part.inside, used: tenth(all.reduce((sum, one) => sum + one.used, 0)), extra: sumOf("extra"), share: sumOf("share"), borrowed: sumOf("borrowed"), lent: sumOf("lent"), expired: sumOf("expired") };
  });
  return {
    "began-at": time(start),
    "ended-at": time(end),
    used: tenth(used),
    expired: Math.max(0, tenth(100 - tenth(used))),
    elsewhere: outside === null ? null : elsewhere!,
    "before-measuring": earlier!,
    reserve: reserve === null ? null : { share: reserve, left: tenth(reserveLeft!) },
    rows: rows.filter((row) => row.used > 0 || (row.share ?? 0) > 0),
  };
}

const budgetsOf = (store: Weeks, week: FinishedPeriod): Part[] => store.stoodIn(week).map(({ budget, product, ...stood }) => ({ kind: "budget", id: budget, inside: product, ...stood }));

/** A week from before Broam 0.2.0 has whom each charge was for, and not which budgets there were. An epic's use is shown inside its product's all the same, so that a product's row is about the same in every week. */
function ownersOf(store: Weeks, week: FinishedPeriod): Part[] {
  const used = new Map<string, number>();
  for (const { name, percent } of store.chargedIn(week, "owner")) {
    const owner = name ?? UNASSIGNED;
    used.set(owner, (used.get(owner) ?? 0) + percent);
    const product = owner.split("/")[0]!;
    if (!used.has(product)) used.set(product, 0);
  }
  // By their parts, because a hyphen comes before the slash and would put another product between one and its epics.
  const placeOf = (owner: string): readonly string[] => [owner === UNASSIGNED ? "1" : "0", ...owner.split("/")];
  return [...used].sort(([one], [other]) => compared(placeOf(one), placeOf(other))).map(([owner, percent]) => {
    const [product, epic] = owner.split("/") as [string, string?];
    return { kind: "budget", id: owner, name: owner === UNASSIGNED ? "Unassigned" : (epic ?? product), inside: epic === undefined ? null : product, used: percent, extra: null, ...NO_SHARE };
  });
}

/** Puts paths in order part by part, and one before those inside it. */
function compared(one: readonly string[], other: readonly string[]): number {
  const at = one.findIndex((part, index) => part !== other[index]);
  return at === -1 ? one.length - other.length : at >= other.length || one[at]! > other[at]! ? 1 : -1;
}

const byUse = (one: Part, other: Part): number => other.used - one.used || (one.name < other.name ? -1 : 1);
/** The sum of what is the same, whatever was scheduled of it. */
const sumOf = (rows: ReturnType<Weeks["chargedIn"]>, isKnown: boolean): Pick<Part, "used" | "extra"> => ({ used: rows.reduce((sum, { percent }) => sum + percent, 0), extra: isKnown ? rows.reduce((sum, { extra }) => sum + (extra ?? 0), 0) : null });

function typesOf(store: Weeks, week: FinishedPeriod): Part[] {
  const [named, rest] = split(store.chargedIn(week, "work-type"), ({ name }) => name !== null);
  const isKnown = week.reserve !== null;
  return [
    ...[...Map.groupBy(named, ({ name }) => name!)].map(([type, rows]): Part => ({ kind: "work-type", id: type, name: typeName(type), inside: null, ...sumOf(rows, isKnown), ...NO_SHARE })).sort(byUse),
    { kind: "no-work-type", id: null, name: "No type", inside: null, ...sumOf(rest, isKnown), ...NO_SHARE },
  ];
}

function peopleOf(store: Weeks, week: FinishedPeriod): Part[] {
  const [registered, rest] = split(store.chargedIn(week, "operator"), ({ name }) => name !== null);
  const [scheduled, nobody] = split(rest, (one) => one.scheduled);
  const isKnown = week.reserve !== null;
  return [
    ...[...Map.groupBy(registered, ({ name }) => name!)].map(([operator, rows]): Part => ({ kind: "operator", id: operator, name: operator, inside: null, ...sumOf(rows, isKnown), ...NO_SHARE })).sort(byUse),
    { kind: "scheduled", id: null, name: "Scheduled", inside: null, ...sumOf(scheduled, isKnown), ...NO_SHARE },
    { kind: "nobody", id: null, name: "Nobody registered", inside: null, ...sumOf(nobody, isKnown), ...NO_SHARE },
  ];
}

const split = <One>(all: readonly One[], isFirst: (one: One) => boolean): readonly [One[], One[]] => [all.filter(isFirst), all.filter((one) => !isFirst(one))];

/** What each work type used in the last finished week of each weekly pool. */
export function lastWeekByType(store: Pick<Store, "lastPeriods" | "chargedIn">, pools: readonly Pick<Pool, "id" | "limit">[]): ReadonlyMap<WorkType, UsedByPool> {
  const found = new Map<WorkType, { readonly pool: string; readonly used: number }[]>();
  for (const { id: pool, limit } of pools.filter((one) => kindOf(one.limit) === "weekly")) {
    for (const last of store.lastPeriods(limit, 1)) {
      for (const [type, rows] of Map.groupBy(store.chargedIn(last, "work-type"), ({ name }) => name)) {
        const used = tenth(sumOf(rows, false).used);
        if (type !== null && used > 0) found.getOrInsertComputed(type, () => []).push({ pool, used });
      }
    }
  }
  return found;
}
