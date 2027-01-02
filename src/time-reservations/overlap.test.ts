import assert from "node:assert/strict";
import test from "node:test";
import { DAY, HOUR, type Seconds } from "../pools/types.ts";
import { overCap } from "./overlap.ts";
import { covers, windowsBetween, type Reservation } from "./schedule.ts";

const at = (time: string): Seconds => Date.parse(time) / 1000;
const NOW = at("2027-01-04T00:00Z");

const recurring = (id: string, reservedPct: number, startLocal: string, over: Partial<Reservation> = {}): Reservation =>
  ({ id, budget: "bdg_ana", name: id, providers: ["claude"], reservedPct, tz: "UTC", durationMin: 120, releaseIdleMin: null, enabled: true, kind: "recurring", days: [0, 1, 2, 3, 4, 5, 6], startLocal, ...over }) as Reservation;
const once = (id: string, reservedPct: number, startAt: Seconds, over: Partial<Reservation> = {}): Reservation =>
  ({ id, budget: "bdg_bob", name: id, providers: ["claude"], reservedPct, tz: "UTC", durationMin: 120, releaseIdleMin: null, enabled: true, kind: "once", startAt, ...over }) as Reservation;

test("reservations at the same time keep 80% at most", () => {
  assert.deepEqual(overCap([recurring("a", 50, "13:00"), recurring("b", 30, "14:00")], NOW), []);
  assert.deepEqual(overCap([recurring("a", 50, "13:00"), recurring("b", 31, "14:00")], NOW), [{ provider: "claude", reservedPct: 81, at: at("2027-01-04T14:00Z"), reservations: ["a", "b"] }]);
});

test("those that follow each other, are on other days, or on other providers, do not add up", () => {
  assert.deepEqual(overCap([recurring("a", 80, "13:00"), recurring("b", 80, "15:00")], NOW), []);
  assert.deepEqual(overCap([recurring("a", 80, "13:00", { days: [1] }), recurring("b", 80, "13:00", { days: [2] })], NOW), []);
  assert.deepEqual(overCap([recurring("a", 80, "13:00"), recurring("b", 80, "13:00", { providers: ["codex"] })], NOW), []);
});

test("* counts for every provider", () => {
  const found = overCap([recurring("a", 50, "13:00", { providers: ["*"] }), recurring("b", 50, "13:00", { providers: ["codex", "antigravity"] })], NOW);
  assert.deepEqual(found.map(({ provider, reservedPct }) => [provider, reservedPct]), [["codex", 100], ["antigravity", 100]]);
});

test("the time at which the most is kept is named", () => {
  const [found] = overCap([recurring("a", 50, "13:00", { durationMin: 300 }), recurring("b", 40, "14:00"), recurring("c", 30, "15:00")], NOW);
  assert.deepEqual([found!.at, found!.reservedPct, found!.reservations], [at("2027-01-04T15:00Z"), 120, ["a", "b", "c"]]);
});

test("reservations of two time zones meet only while their clocks are apart by so much", () => {
  // Los Angeles is 9 hours behind Berlin, but 8 for the two weeks in March in which only Los Angeles has gone forward.
  const angeles = recurring("a", 50, "06:00", { tz: "America/Los_Angeles", durationMin: 60 });
  const berlin = recurring("b", 50, "14:00", { tz: "Europe/Berlin", durationMin: 60 });
  const [found] = overCap([angeles, berlin], NOW);
  assert.equal(found!.at, at("2027-03-14T13:00Z"));
});

test("a single one meets a weekly one however far ahead it is", () => {
  const later = once("b", 40, at("2029-06-12T13:30Z"));
  assert.equal(overCap([recurring("a", 50, "13:00"), later], NOW)[0]!.at, at("2029-06-12T13:30Z"));
  assert.equal(overCap([later, once("c", 50, at("2029-06-12T14:00Z"))], NOW).length, 1);
});

test("what is past, and what is switched off, does not count", () => {
  assert.deepEqual(overCap([once("a", 80, NOW - DAY), once("b", 80, NOW - DAY)], NOW), []);
  assert.deepEqual(overCap([recurring("a", 80, "13:00"), recurring("b", 80, "13:00", { enabled: false })], NOW), []);
});

test("one that meets itself at a clock change counts once", () => {
  // A whole day from 13:00 reaches past 13:00 of the next day when that day is an hour short.
  assert.deepEqual(overCap([recurring("a", 80, "13:00", { tz: "Europe/Berlin", durationMin: 1440 })], NOW), []);
});

test("what passes the check keeps 80% at most at every time, and what does not has a time that keeps more", () => {
  let seed = 13;
  const random = (below: number): number => (seed = (seed * 48271) % 2147483647) % below;
  const zones = ["America/Los_Angeles", "Europe/Berlin", "Asia/Kolkata", "UTC"];
  const keptAt = (reservations: readonly Reservation[], time: Seconds): number =>
    reservations.filter((one) => covers(one, "claude") && windowsBetween(one, time, time + 1).length > 0).reduce((sum, one) => sum + one.reservedPct, 0);
  let refused = 0;
  for (let run = 0; run < 40; run++) {
    const reservations = Array.from({ length: 2 + random(3) }, (_, index) =>
      recurring(`r${index}`, 10 + random(60), `${String(random(24)).padStart(2, "0")}:00`, { tz: zones[random(zones.length)]!, durationMin: 60 + random(600), days: [random(7), random(7)] }),
    );
    const [found] = overCap(reservations, NOW);
    if (found === undefined) for (let sample = 0; sample < 200; sample++) assert.ok(keptAt(reservations, NOW + random(365 * DAY / HOUR) * HOUR + random(HOUR)) <= 80);
    else {
      refused++;
      assert.equal(keptAt(reservations, found.at), found.reservedPct);
    }
  }
  assert.ok(refused > 0 && refused < 40, `${refused} of 40 were refused`);
});
