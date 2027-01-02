import assert from "node:assert/strict";
import test from "node:test";
import { DAY, HOUR, type Seconds } from "../pools/types.ts";
import { covers, windowsBetween, type Reservation, type Window } from "./schedule.ts";

const at = (time: string): Seconds => Date.parse(time) / 1000;
const written = ({ from, until }: Window): [string, string] => [new Date(from * 1000).toISOString().slice(0, 16), new Date(until * 1000).toISOString().slice(0, 16)];

const recurring = (tz: string, startLocal: string, { days = [0, 1, 2, 3, 4, 5, 6], durationMin = 120 } = {}): Reservation => ({
  id: "reservation-1", budget: "bdg_ana", name: "Afternoons", providers: ["claude"], reservedPct: 60, tz, durationMin, releaseIdleMin: null, enabled: true,
  kind: "recurring", days, startLocal,
});
const once = (startAt: Seconds, durationMin = 180): Reservation => ({
  id: "reservation-2", budget: "bdg_ana", name: "Workshop", providers: ["*"], reservedPct: 40, tz: "Europe/Berlin", durationMin, releaseIdleMin: null, enabled: true,
  kind: "once", startAt,
});

test("a recurring reservation is on its days, by the clock of its time zone", () => {
  // 2027-03-01 is a Monday, and Los Angeles is 8 hours behind then.
  const found = windowsBetween(recurring("America/Los_Angeles", "13:00", { days: [1, 3] }), at("2027-03-01T00:00Z"), at("2027-03-08T00:00Z"));
  assert.deepEqual(found.map(written), [["2027-03-01T21:00", "2027-03-01T23:00"], ["2027-03-03T21:00", "2027-03-03T23:00"]]);
});

test("the day is that of the time zone, not of UTC", () => {
  // Sunday 08:00 in Auckland is still Saturday in UTC.
  const [found] = windowsBetween(recurring("Pacific/Auckland", "08:00", { days: [0] }), at("2027-01-01T00:00Z"), at("2027-01-08T00:00Z"));
  assert.deepEqual(written(found!), ["2027-01-02T19:00", "2027-01-02T21:00"]);
});

test("the clock time stays when the clocks go forward and back", () => {
  const afternoons = recurring("America/Los_Angeles", "13:00");
  const starts = (from: string, to: string): string[] => windowsBetween(afternoons, at(from), at(to)).map((window) => written(window)[0]);
  assert.deepEqual(starts("2027-03-13T12:00Z", "2027-03-15T00:00Z"), ["2027-03-13T21:00", "2027-03-14T20:00"]);
  assert.deepEqual(starts("2027-11-06T12:00Z", "2027-11-08T00:00Z"), ["2027-11-06T20:00", "2027-11-07T21:00"]);
});

test("a time that the clocks skip becomes the next one there is", () => {
  const dayOf = (reservation: Reservation, day: string): [string, string][] => windowsBetween(reservation, at(`${day}T08:00Z`), at(`${day}T18:00Z`)).map(written);
  // In Los Angeles the clocks go from 02:00 to 03:00, so 02:30 becomes 03:00, which is 10:00 UTC, and not 03:30.
  assert.deepEqual(dayOf(recurring("America/Los_Angeles", "02:30"), "2027-03-14"), [["2027-03-14T10:00", "2027-03-14T12:00"]]);
  // In Berlin from 02:00 to 03:00 too, at 01:00 UTC.
  assert.deepEqual(windowsBetween(recurring("Europe/Berlin", "02:15"), at("2027-03-28T00:00Z"), at("2027-03-28T05:00Z")).map(written), [["2027-03-28T01:00", "2027-03-28T03:00"]]);
  // Lord Howe Island moves by half an hour, from 02:00 to 02:30.
  assert.deepEqual(windowsBetween(recurring("Australia/Lord_Howe", "02:10"), at("2027-10-02T14:00Z"), at("2027-10-02T18:00Z")).map(written), [["2027-10-02T15:30", "2027-10-02T17:30"]]);
});

test("of a time that comes twice the first counts", () => {
  const found = windowsBetween(recurring("America/Los_Angeles", "01:30", { durationMin: 30 }), at("2027-11-07T07:00Z"), at("2027-11-07T12:00Z"));
  assert.deepEqual(found.map(written), [["2027-11-07T08:30", "2027-11-07T09:00"]]);
});

test("how long it lasts is time that passes, also over a clock change", () => {
  const [found] = windowsBetween(recurring("America/Los_Angeles", "01:00", { durationMin: 180 }), at("2027-03-14T09:00Z"), at("2027-03-14T10:00Z"));
  assert.equal(found!.until - found!.from, 3 * HOUR);
});

test("a time that began before `from` and has not ended is there, and one that ends at `from` is not", () => {
  const nights = recurring("UTC", "22:00", { durationMin: 240 });
  assert.deepEqual(windowsBetween(nights, at("2027-05-02T01:00Z"), at("2027-05-02T03:00Z")).map(written), [["2027-05-01T22:00", "2027-05-02T02:00"]]);
  assert.deepEqual(windowsBetween(nights, at("2027-05-02T02:00Z"), at("2027-05-02T22:00Z")), []);
});

test("a single one is there once", () => {
  const workshop = once(at("2027-03-16T08:00Z"));
  assert.deepEqual(windowsBetween(workshop, at("2027-03-01T00:00Z"), at("2027-04-01T00:00Z")).map(written), [["2027-03-16T08:00", "2027-03-16T11:00"]]);
  assert.equal(windowsBetween(workshop, at("2027-03-16T10:59Z"), at("2027-03-17T00:00Z")).length, 1);
  assert.deepEqual(windowsBetween(workshop, at("2027-03-16T11:00Z"), at("2027-03-17T00:00Z")), []);
});

test("it covers the providers that it names, and all of them with *", () => {
  assert.equal(covers(recurring("UTC", "00:00"), "claude"), true);
  assert.equal(covers(recurring("UTC", "00:00"), "codex"), false);
  assert.equal(covers(once(0), "antigravity"), true);
});

test("every time of a year begins by its own clock, once on each of its days", () => {
  let seed = 7;
  const random = (below: number): number => (seed = (seed * 48271) % 2147483647) % below;
  const zones = ["America/Los_Angeles", "Europe/Berlin", "Europe/London", "Australia/Lord_Howe", "America/Santiago", "Asia/Kolkata", "UTC"];
  const two = (number: number): string => String(number).padStart(2, "0");
  for (let run = 0; run < 60; run++) {
    const tz = zones[random(zones.length)]!;
    // Half of them at an hour in which clocks change.
    const startLocal = `${two(random(2) === 0 ? random(4) : random(24))}:${two(random(60))}`;
    const days = [0, 1, 2, 3, 4, 5, 6].filter(() => random(2) === 0);
    const from = at("2027-01-01T00:00Z");
    const found = windowsBetween(recurring(tz, startLocal, { days, durationMin: 1 + random(1439) }), from, from + 365 * DAY);
    const dates = new Set<string>();
    for (const [index, window] of found.entries()) {
      const start = Temporal.Instant.fromEpochMilliseconds(window.from * 1000).toZonedDateTimeISO(tz);
      assert.ok(days.includes(start.dayOfWeek % 7), `${tz} ${start}`);
      assert.ok(index === 0 || found[index - 1]!.from < window.from);
      dates.add(start.toPlainDate().toString());
      const clock = `${two(start.hour)}:${two(start.minute)}`;
      // A skipped time begins at the change, and so less than an hour of the clock later.
      if (clock !== startLocal) assert.ok(start.subtract({ nanoseconds: 1 }).offsetNanoseconds < start.offsetNanoseconds, `${tz} ${startLocal} became ${clock}`);
    }
    assert.equal(dates.size, found.length);
    if (days.length > 0) assert.ok(found.length >= days.length * 52);
  }
});
