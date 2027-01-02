import type { KnownProvider, ReservationId } from "../interface/http-api.generated.ts";
import { DAY, type Seconds } from "../pools/types.ts";
import { covers, windowsBetween, type Reservation, type Window } from "./schedule.ts";

// Whether reservations that are at the same time keep more of a limit than they may.

/** The most that reservations which overlap on one provider may keep of a limit, in percent. */
export const RESERVED_CAP = 80;
/** More than a year, so that weekly reservations meet under every combination of their zones' clock changes. */
const AHEAD = 400 * DAY;
const PROVIDERS: readonly KnownProvider[] = ["claude", "codex", "antigravity"];

/** The time at which the reservations of one provider keep the most, where that is more than they may. */
export interface Overlap {
  readonly provider: KnownProvider;
  readonly reservedPct: number;
  /** When they keep it for the first time. */
  readonly at: Seconds;
  readonly reservations: readonly ReservationId[];
}

interface Timed {
  readonly reservation: Reservation;
  readonly window: Window;
}

/** The times that have to be looked at: those of the next year and more, and those at the time of a single one that is later. */
function timesFrom(reservations: readonly Reservation[], now: Seconds): Timed[] {
  const singles = reservations.flatMap((reservation) => (reservation.kind === "once" ? windowsBetween(reservation, now, Infinity) : []));
  const spans = [{ from: now, until: now + AHEAD }, ...singles.filter(({ until }) => until > now + AHEAD)];
  return reservations.flatMap((reservation) => {
    const found = new Map<Seconds, Window>();
    for (const span of spans) for (const window of windowsBetween(reservation, span.from, span.until)) found.set(window.from, window);
    return [...found.values()].map((window) => ({ reservation, window }));
  });
}

function most(provider: KnownProvider, times: readonly Timed[]): Overlap | null {
  const changes = times
    .filter(({ reservation }) => covers(reservation, provider))
    .flatMap(({ reservation, window }) => [
      { at: window.from, by: 1, reservation },
      { at: window.until, by: -1, reservation },
    ])
    // What ends at a time is gone before what begins then.
    .toSorted((one, other) => one.at - other.at || one.by - other.by);
  // How many times of each are now, so that one which overlaps itself at a clock change counts once.
  const open = new Map<Reservation, number>();
  let worst: Overlap | null = null;
  for (const { at, by, reservation } of changes) {
    const count = (open.get(reservation) ?? 0) + by;
    if (count === 0) open.delete(reservation);
    else open.set(reservation, count);
    if (by < 0) continue;
    const reservedPct = [...open.keys()].reduce((sum, { reservedPct }) => sum + reservedPct, 0);
    if (reservedPct > (worst?.reservedPct ?? RESERVED_CAP) + 1e-9) worst = { provider, reservedPct, at, reservations: [...open.keys()].map(({ id }) => id) };
  }
  return worst;
}

/** Where the enabled reservations keep more than they may, from `now` on, for each provider that has such a time. A change that leaves any is refused. */
export function overCap(reservations: Iterable<Reservation>, now: Seconds): Overlap[] {
  const times = timesFrom([...reservations].filter(({ enabled }) => enabled), now);
  return PROVIDERS.flatMap((provider) => most(provider, times) ?? []);
}
