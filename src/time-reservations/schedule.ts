import type { BudgetId, KnownProvider, ReservationId } from "../interface/http-api.generated.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";

// When each time reservation is. Everything here comes from what it is given, and nothing is kept.

/** A part of providers' short limits that is kept for one budget at certain times. */
export type Reservation = {
  readonly id: ReservationId;
  readonly budget: BudgetId;
  readonly name: string;
  readonly providers: readonly (KnownProvider | "*")[];
  /** Percent of each covered limit. */
  readonly reservedPct: number;
  /** The time zone of the IANA database in which `days` and `startLocal` are read. */
  readonly tz: string;
  readonly durationMin: number;
  /** After how many minutes without work of the budget the rest is given back, or `null` to keep it to its end. */
  readonly releaseIdleMin: number | null;
  readonly enabled: boolean;
} & (
  | {
      readonly kind: "recurring";
      /** The days on which it begins, from 0 for Sunday to 6 for Saturday. */
      readonly days: readonly number[];
      /** When it begins on them, such as `13:00`. */
      readonly startLocal: string;
    }
  | { readonly kind: "once"; readonly startAt: Seconds }
);

/** One time of a reservation. `until` is not in it. */
export interface Window {
  readonly from: Seconds;
  readonly until: Seconds;
}

export const covers = ({ providers }: Pick<Reservation, "providers">, provider: KnownProvider): boolean => providers.includes("*") || providers.includes(provider);

/** When a clock in a time zone shows a time of a day. A time that a clock change skips becomes the next one there is, and of one that comes twice the first counts. */
function instantOf(date: Temporal.PlainDate, time: string, tz: string): Seconds {
  const wanted = date.toPlainDateTime(time);
  const found = wanted.toZonedDateTime(tz, { disambiguation: "compatible" });
  // "compatible" moves a skipped time on by as long as the clock skipped, and the next one there is comes earlier: at the change itself.
  const at = found.toPlainDateTime().equals(wanted) ? found : wanted.toZonedDateTime(tz, { disambiguation: "earlier" }).getTimeZoneTransition("next")!;
  return at.epochMilliseconds / 1000;
}

const dateIn = (at: Seconds, tz: string): Temporal.PlainDate => Temporal.Instant.fromEpochMilliseconds(at * 1000).toZonedDateTimeISO(tz).toPlainDate();

/** The times of a reservation of which something is between `from` and `to`, the earliest first. Whether it is enabled makes no difference. */
export function windowsBetween(reservation: Reservation, from: Seconds, to: Seconds): Window[] {
  const length = reservation.durationMin * MINUTE;
  const isBetween = (window: Window): boolean => window.until > from && window.from < to;
  if (reservation.kind === "once") return [{ from: reservation.startAt, until: reservation.startAt + length }].filter(isBetween);
  const { tz, days, startLocal } = reservation;
  const found: Window[] = [];
  // A day on each side, for the clock changes.
  const last = dateIn(to, tz).add({ days: 1 });
  for (let date = dateIn(from - length, tz).subtract({ days: 1 }); Temporal.PlainDate.compare(date, last) <= 0; date = date.add({ days: 1 })) {
    if (!days.includes(date.dayOfWeek % 7)) continue;
    const start = instantOf(date, startLocal, tz);
    const window = { from: start, until: start + length };
    if (isBetween(window)) found.push(window);
  }
  return found;
}
