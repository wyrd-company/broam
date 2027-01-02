import type { BudgetId, KnownProvider, ReservationId } from "../interface/http-api.generated.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import { covers, windowsBetween, type Reservation, type Window } from "./schedule.ts";

// How full a limit shorter than a day may be for the work of each budget, by the time reservations that there are.
// Everything here comes from what it is given, and nothing is kept.

/** How full such a limit is before no more work begins, so that the turns in progress can end. */
export const SHORT_CEILING = 95;
/** How full it may be for a thread with an override. */
export const OVERRIDE_CEILING = 99;
/** What a start is expected to use of such a limit while nothing says it, in percent. */
export const UNKNOWN_START = 5;

/** One provider's limit that is shorter than a day, as it stands. */
export interface ShortPool {
  readonly provider: KnownProvider;
  /** Percent of it that the provider says is used. */
  readonly used: number;
  /** `null` while it has not begun. */
  readonly resetsAt: Seconds | null;
  /** How long it is, less than a day. */
  readonly length: Seconds;
  /** What all of it holds in US dollars at list price, or `null` while nothing says it. */
  readonly capacityUsd: number | null;
}

/** What the budgets with a reservation have done. */
export interface Activity {
  /** Percent of the limit's current window that each budget's own work used. One that is not here has nothing taken off what is kept for it. */
  readonly used: ReadonlyMap<BudgetId, number>;
  /** Whether a run of the budget was in progress or measured at any time from `from` to `until`. */
  readonly workedBetween: (budget: BudgetId, from: Seconds, until: Seconds) => boolean;
}

/** A reservation that keeps room of a limit now. */
export interface Holding {
  readonly reservation: Reservation;
  readonly window: Window;
  /** `lead-in`: it begins before the limit resets, so what is used now would still fill the limit then. */
  readonly state: "active" | "lead-in";
  /** Percent of the limit that it still keeps, after what its own budget used. */
  readonly remainingPct: number;
}

/** Whether a time of a reservation has ended by itself, because its budget sent nothing in its first minutes. */
export function isReleased({ budget, releaseIdleMin }: Reservation, { from }: Window, { workedBetween }: Pick<Activity, "workedBetween">, now: Seconds): boolean {
  if (releaseIdleMin === null) return false;
  const deadline = from + releaseIdleMin * MINUTE;
  return now >= deadline && !workedBetween(budget, from, deadline);
}

/** The reservations that keep room of a limit now, the one that began or begins first first. */
export function holdingsOn(reservations: Iterable<Reservation>, pool: ShortPool, activity: Activity, now: Seconds): Holding[] {
  // A limit that has not begun would begin with what is sent now.
  const resetsAt = pool.resetsAt !== null && pool.resetsAt > now ? pool.resetsAt : now + pool.length;
  const found: Omit<Holding, "remainingPct">[] = [];
  for (const reservation of reservations) {
    if (!reservation.enabled || !covers(reservation, pool.provider)) continue;
    const window = windowsBetween(reservation, now, resetsAt).find((one) => !isReleased(reservation, one, activity, now));
    if (window !== undefined) found.push({ reservation, window, state: window.from <= now ? "active" : "lead-in" });
  }
  // What a budget used is taken off once, also when it has more than one reservation.
  const unclaimed = new Map(activity.used);
  return found
    .toSorted((one, other) => one.window.from - other.window.from || one.reservation.id.localeCompare(other.reservation.id))
    .map((holding) => {
      const { budget, reservedPct } = holding.reservation;
      const used = unclaimed.get(budget) ?? 0;
      unclaimed.set(budget, Math.max(0, used - reservedPct));
      return { ...holding, remainingPct: Math.max(0, reservedPct - used) };
    });
}

/** What a person granted a thread, as far as it matters here. */
export interface Override {
  /** Whether the person confirmed that it may use what a reservation keeps for another budget. */
  readonly confirmsReservations: boolean;
}

/** Who asks. */
export interface Asking {
  /** The budget that the work counts in, as reservations name it. */
  readonly budget: BudgetId;
  readonly override: Override | null;
}

/** The reservation that a person has to confirm to cross. */
export interface Crossing {
  readonly id: ReservationId;
  readonly name: string;
  readonly budget: BudgetId;
  /** When its time ends. */
  readonly until: Seconds;
}

/** What a limit shorter than a day and its reservations say to some work. */
export interface Check {
  /** How full the limit may be for this work, in percent. */
  readonly ceiling: number;
  /** What reservations of other budgets still keep, in percent of the limit. */
  readonly reservedPct: number;
  /** Those reservations, for the words that say why. */
  readonly holdings: readonly Holding[];
  /** Whether the work may not begin. */
  readonly isHeld: boolean;
  /** With `isHeld`, the first time at which a reset, or the end or release of a reservation, can change the answer. `null` otherwise. */
  readonly recheckAt: Seconds | null;
  /** The first reservation that holds the work unless a person confirms it, also when one has. `null` when none does. */
  readonly crosses: Crossing | null;
}

function check(holdings: readonly Holding[], pool: ShortPool, { budget, override }: Asking, isOver: (ceiling: number) => boolean, now: Seconds): Check {
  const others = holdings.filter(({ reservation, remainingPct }) => reservation.budget !== budget && remainingPct > 0);
  const reservedPct = others.reduce((sum, { remainingPct }) => sum + remainingPct, 0);
  const kept = Math.max(0, SHORT_CEILING - reservedPct);
  const ceiling = override !== null && (reservedPct === 0 || override.confirmsReservations) ? OVERRIDE_CEILING : kept;
  const isHeld = isOver(ceiling);
  const releases = others.flatMap(({ reservation, window }) => (reservation.releaseIdleMin === null ? [] : [window.from + reservation.releaseIdleMin * MINUTE]));
  const changes = [...(pool.resetsAt === null ? [] : [pool.resetsAt]), ...others.map(({ window }) => window.until), ...releases].filter((time) => time > now);
  const first = others[0];
  return {
    ceiling,
    reservedPct,
    holdings: others,
    isHeld,
    recheckAt: isHeld && changes.length > 0 ? Math.min(...changes) : null,
    crosses: first !== undefined && isOver(kept) ? { id: first.reservation.id, name: first.reservation.name, budget: first.reservation.budget, until: first.window.until } : null,
  };
}

/** Whether a turn may begin. What starts have set aside makes no difference to it: only what the provider says is used counts. */
export const checkTurn = (holdings: readonly Holding[], pool: ShortPool, asking: Asking, now: Seconds): Check => check(holdings, pool, asking, (ceiling) => pool.used >= ceiling, now);

/** A start that was admitted, or is to be, whose use is not counted yet. */
export interface Start {
  readonly id: string;
  readonly budget: BudgetId;
  /** What it is expected to use in US dollars at list price, or `null` while nothing says it. */
  readonly expectedUsd: number | null;
}

/** What a start is expected to use of a limit, in percent of it. */
const startPct = ({ expectedUsd }: Pick<Start, "expectedUsd">, { capacityUsd }: Pick<ShortPool, "capacityUsd">): number =>
  expectedUsd === null || capacityUsd === null || capacityUsd <= 0 ? UNKNOWN_START : (expectedUsd / capacityUsd) * 100;

/** What live starts have set aside of a limit beside what reservations keep for their budgets already, as it matters to one budget. */
function setAside(holdings: readonly Holding[], pool: ShortPool, live: readonly Start[], budget: BudgetId): number {
  const byBudget = new Map<BudgetId, number>();
  for (const start of live) byBudget.set(start.budget, (byBudget.get(start.budget) ?? 0) + startPct(start, pool));
  let sum = 0;
  for (const [of, pct] of byBudget) {
    const room = of === budget ? 0 : holdings.filter(({ reservation }) => reservation.budget === of).reduce((kept, { remainingPct }) => kept + remainingPct, 0);
    sum += Math.max(0, pct - room);
  }
  return sum;
}

/** Whether work may start beside the other live starts on the same limit. `live` may have the start itself, which is left out. */
export function checkStart(holdings: readonly Holding[], pool: ShortPool, asking: Asking, start: Pick<Start, "id" | "expectedUsd">, live: readonly Start[], now: Seconds): Check {
  const load = pool.used + setAside(holdings, pool, live.filter(({ id }) => id !== start.id), asking.budget) + startPct(start, pool);
  // Parts of a percent do not add up exactly.
  return check(holdings, pool, asking, (ceiling) => load > ceiling + 1e-9, now);
}
