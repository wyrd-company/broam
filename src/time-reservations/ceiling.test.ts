import assert from "node:assert/strict";
import test from "node:test";
import { HOUR, MINUTE, type Seconds } from "../pools/types.ts";
import { checkStart, checkTurn, holdingsOn, type Activity, type Asking, type ShortPool, type Start } from "./ceiling.ts";
import type { Reservation } from "./schedule.ts";

const at = (time: string): Seconds => Date.parse(`2027-03-09T${time}Z`) / 1000;

const reservation = (id: string, budget: string, reservedPct: number, startLocal = "13:00", over: Partial<Reservation> = {}): Reservation =>
  ({ id, budget, name: `${budget} time`, providers: ["claude"], reservedPct, tz: "UTC", durationMin: 180, releaseIdleMin: null, enabled: true, kind: "recurring", days: [0, 1, 2, 3, 4, 5, 6], startLocal, ...over }) as Reservation;

const ANA = reservation("reservation-1", "bdg_ana", 60);
const BOB = reservation("reservation-2", "bdg_bob", 20);

const pool = (over: Partial<ShortPool> = {}): ShortPool => ({ provider: "claude", used: 0, resetsAt: null, length: 5 * HOUR, capacityUsd: 100, ...over });
const activity = (used: Record<string, number> = {}, workedBetween: Activity["workedBetween"] = () => true): Activity => ({ used: new Map(Object.entries(used)), workedBetween });
const asking = (budget = "bdg_other", override: Asking["override"] = null): Asking => ({ budget, override });

const held = (reservations: readonly Reservation[], time: Seconds, on = pool(), did = activity()): [string, string, number][] =>
  holdingsOn(reservations, on, did, time).map(({ reservation, state, remainingPct }) => [reservation.id, state, remainingPct]);

test("a reservation holds room during its time, until its end", () => {
  assert.deepEqual(held([ANA], at("13:00")), [["reservation-1", "active", 60]]);
  assert.deepEqual(held([ANA], at("15:59"), pool({ resetsAt: at("17:00") })), [["reservation-1", "active", 60]]);
  assert.deepEqual(held([ANA], at("16:00"), pool({ resetsAt: at("17:00") })), []);
});

test("before its time it holds room when the limit would still be full of what is sent now", () => {
  // A limit that has not begun would begin now, and end 5 hours from now.
  assert.deepEqual(held([ANA], at("08:01")), [["reservation-1", "lead-in", 60]]);
  assert.deepEqual(held([ANA], at("08:00")), []);
  // One that has begun ends when it says.
  assert.deepEqual(held([ANA], at("10:00"), pool({ resetsAt: at("13:01") })), [["reservation-1", "lead-in", 60]]);
  assert.deepEqual(held([ANA], at("10:00"), pool({ resetsAt: at("13:00") })), []);
  // One whose reset has passed has not begun.
  assert.deepEqual(held([ANA], at("10:00"), pool({ resetsAt: at("09:00") })), [["reservation-1", "lead-in", 60]]);
});

test("only an enabled reservation of the limit's provider holds room", () => {
  assert.deepEqual(held([{ ...ANA, enabled: false }], at("14:00")), []);
  assert.deepEqual(held([ANA], at("14:00"), pool({ provider: "codex" })), []);
  assert.equal(held([{ ...ANA, providers: ["*"] }], at("14:00"), pool({ provider: "codex" })).length, 1);
});

test("what the budget used itself is taken off what is kept for it, also before its time", () => {
  assert.deepEqual(held([ANA], at("14:00"), pool(), activity({ bdg_ana: 25 })), [["reservation-1", "active", 35]]);
  assert.deepEqual(held([ANA], at("12:00"), pool(), activity({ bdg_ana: 25 })), [["reservation-1", "lead-in", 35]]);
  const usedUp = holdingsOn([ANA], pool({ used: 80 }), activity({ bdg_ana: 70 }), at("14:00"));
  const check = checkTurn(usedUp, pool({ used: 80 }), asking(), at("14:00"));
  assert.deepEqual([check.ceiling, check.reservedPct, check.isHeld, check.crosses], [95, 0, false, null]);
});

test("what a budget used is taken off once, also with two of its reservations", () => {
  const later = reservation("reservation-3", "bdg_ana", 20, "14:00");
  assert.deepEqual(held([later, ANA], at("14:00"), pool(), activity({ bdg_ana: 30 })), [["reservation-1", "active", 30], ["reservation-3", "active", 20]]);
  assert.deepEqual(held([later, ANA], at("14:00"), pool(), activity({ bdg_ana: 70 })), [["reservation-1", "active", 0], ["reservation-3", "active", 10]]);
});

test("without work in its first minutes the rest of that time is given back", () => {
  const idle = { ...ANA, releaseIdleMin: 30 };
  const nothing = activity({}, () => false);
  assert.equal(held([idle], at("13:29"), pool(), nothing).length, 1);
  assert.deepEqual(held([idle], at("13:30"), pool(), nothing), []);
  assert.deepEqual(held([idle], at("15:00"), pool(), nothing), []);
  const asked: [Seconds, Seconds][] = [];
  // Only its first minutes count, so that work which comes later takes nothing back.
  held([idle], at("15:00"), pool(), activity({}, (budget, from, until) => (asked.push([from, until]), budget === "bdg_ana")));
  assert.deepEqual(asked, [[at("13:00"), at("13:30")]]);
  assert.equal(held([idle], at("15:00"), pool(), activity({}, (budget) => budget === "bdg_ana")).length, 1);
  // Before its time nothing can be missing yet.
  assert.equal(held([idle], at("12:00"), pool(), nothing).length, 1);
});

test("a release ends only that time, and the next one still holds room ahead", () => {
  const daily = reservation("reservation-1", "bdg_ana", 60, "13:00", { durationMin: 1440, releaseIdleMin: 30 });
  const [next] = holdingsOn([daily], pool(), activity({}, () => false), at("12:00") + 24 * HOUR - 2 * MINUTE);
  assert.deepEqual([next!.state, next!.window.from], ["lead-in", at("13:00") + 24 * HOUR]);
});

test("a turn of another budget is held once the limit is as full as its ceiling", () => {
  const check = (used: number, budget?: string) => {
    const on = pool({ used, resetsAt: at("17:00") });
    return checkTurn(holdingsOn([ANA], on, activity(), at("14:00")), on, asking(budget), at("14:00"));
  };
  assert.deepEqual([check(34.9).ceiling, check(34.9).isHeld, check(34.9).recheckAt, check(34.9).crosses], [35, false, null, null]);
  const full = check(35);
  assert.deepEqual([full.isHeld, full.reservedPct, full.recheckAt], [true, 60, at("16:00")]);
  assert.deepEqual(full.crosses, { id: "reservation-1", name: "bdg_ana time", budget: "bdg_ana", until: at("16:00") });
  // Its own budget goes on to the ceiling that everybody has.
  assert.deepEqual([check(94, "bdg_ana").ceiling, check(94, "bdg_ana").isHeld], [95, false]);
  assert.deepEqual([check(95, "bdg_ana").isHeld, check(95, "bdg_ana").crosses, check(95, "bdg_ana").recheckAt], [true, null, at("17:00")]);
});

test("held work is looked at again when a reservation may be given back", () => {
  const on = pool({ used: 40, resetsAt: at("17:00") });
  const check = (time: Seconds) => checkTurn(holdingsOn([{ ...ANA, releaseIdleMin: 30 }], on, activity(), time), on, asking(), time);
  assert.equal(check(at("12:00")).recheckAt, at("13:30"));
  assert.equal(check(at("14:00")).recheckAt, at("16:00"));
});

test("two budgets with reservations at the same time keep each other's room", () => {
  const on = pool();
  const holdings = holdingsOn([ANA, BOB], on, activity(), at("14:00"));
  const ceiling = (budget: string) => checkTurn(holdings, on, asking(budget), at("14:00")).ceiling;
  assert.deepEqual([ceiling("bdg_ana"), ceiling("bdg_bob"), ceiling("bdg_other")], [75, 35, 15]);
});

test("reservations that follow each other within one limit add up, and the ceiling stops at nothing", () => {
  const evening = reservation("reservation-3", "bdg_bob", 60, "16:00");
  const on = pool();
  const check = checkTurn(holdingsOn([ANA, evening], on, activity(), at("12:00")), on, asking(), at("12:00"));
  assert.deepEqual([check.ceiling, check.reservedPct, check.isHeld], [0, 120, true]);
});

test("an override passes the ceiling, and another budget's reservation only when a person confirmed that", () => {
  const check = (used: number, override: Asking["override"], reservations = [ANA]) => {
    const on = pool({ used });
    return checkTurn(holdingsOn(reservations, on, activity(), at("14:00")), on, asking("bdg_other", override), at("14:00"));
  };
  const unconfirmed = check(40, { confirmsReservations: false });
  assert.deepEqual([unconfirmed.ceiling, unconfirmed.isHeld, unconfirmed.crosses?.id], [35, true, "reservation-1"]);
  const confirmed = check(40, { confirmsReservations: true });
  assert.deepEqual([confirmed.ceiling, confirmed.isHeld, confirmed.crosses?.id], [99, false, "reservation-1"]);
  assert.equal(check(99, { confirmsReservations: true }).isHeld, true);
  const alone = check(98, { confirmsReservations: false }, []);
  assert.deepEqual([alone.ceiling, alone.isHeld, alone.crosses], [99, false, null]);
});

const start = (id: string, budget = "bdg_other", expectedUsd: number | null = 10): Start => ({ id, budget, expectedUsd });
const startCheck = (one: Start, live: readonly Start[], { used = 5, capacityUsd = 100 as number | null, reservations = [ANA] as readonly Reservation[], override = null as Asking["override"] } = {}) => {
  const on = pool({ used, capacityUsd });
  return checkStart(holdingsOn(reservations, on, activity(), at("14:00")), on, asking(one.budget, override), one, live, at("14:00"));
};

test("starts that are admitted side by side count against each other", () => {
  const live: Start[] = [];
  const admitted = ["a", "b", "c", "d"].map((id) => {
    const one = start(id);
    const isAdmitted = !startCheck(one, live).isHeld;
    if (isAdmitted) live.push(one);
    return isAdmitted;
  });
  // 5% is used and 35% is the ceiling, so three of 10% fit, the last one exactly.
  assert.deepEqual(admitted, [true, true, true, false]);
  // A start is not held by what it set aside itself.
  assert.equal(startCheck(live[2]!, live).isHeld, false);
});

test("a protected budget's own starts count only where they pass what is kept for it", () => {
  assert.equal(startCheck(start("mine"), [start("theirs", "bdg_ana", 60)], { used: 25 }).isHeld, false);
  assert.equal(startCheck(start("mine"), [start("theirs", "bdg_ana", 70)], { used: 25 }).isHeld, true);
  assert.equal(startCheck(start("mine"), [start("one", "bdg_ana", 35), start("two", "bdg_ana", 35)], { used: 25 }).isHeld, true);
  // For itself they count in full: 5 + 80 + 10 is its 95.
  assert.equal(startCheck(start("mine", "bdg_ana"), [start("theirs", "bdg_ana", 80)]).isHeld, false);
  assert.equal(startCheck(start("mine", "bdg_ana"), [start("theirs", "bdg_ana", 81)]).isHeld, true);
});

test("a start counts as 5% while nothing says what it uses of the limit", () => {
  for (const [expectedUsd, capacityUsd] of [[10, null], [null, 100], [10, 0]] as const) {
    assert.equal(startCheck(start("mine", "bdg_other", expectedUsd), [], { used: 30, capacityUsd }).isHeld, false);
    assert.equal(startCheck(start("mine", "bdg_other", expectedUsd), [], { used: 30.1, capacityUsd }).isHeld, true);
  }
});

test("a start that would pass the ceiling waits, also with no reservation", () => {
  const check = startCheck(start("mine"), [], { used: 89, reservations: [] });
  assert.deepEqual([check.isHeld, check.crosses], [true, null]);
  // With an override it may fill the limit to 99%, which 89% and 10% just do.
  assert.equal(startCheck(start("mine"), [], { used: 89, reservations: [], override: { confirmsReservations: false } }).isHeld, false);
});

test("a start that only a reservation keeps back says what to confirm", () => {
  const waits = startCheck(start("mine"), [], { used: 30 });
  assert.deepEqual([waits.isHeld, waits.crosses?.id, waits.recheckAt], [true, "reservation-1", at("16:00")]);
  assert.equal(startCheck(start("mine"), [], { used: 30, override: { confirmsReservations: true } }).isHeld, false);
});

test("what is kept is never less than nothing, and adds up to what a budget has not used", () => {
  let seed = 11;
  const random = (below: number): number => (seed = (seed * 48271) % 2147483647) % below;
  for (let run = 0; run < 500; run++) {
    const reservations = Array.from({ length: 1 + random(4) }, (_, index) => reservation(`reservation-${index}`, `bdg_${random(2)}`, 1 + random(80), `${String(10 + random(8)).padStart(2, "0")}:00`));
    const used = { bdg_0: random(100), bdg_1: random(100) };
    const on = pool({ used: random(101), ...(random(2) === 0 ? {} : { resetsAt: at("12:00") + random(5 * HOUR) }) });
    const holdings = holdingsOn(reservations, on, activity(used), at("12:00"));
    for (const budget of ["bdg_0", "bdg_1"] as const) {
      const own = holdings.filter(({ reservation }) => reservation.budget === budget);
      assert.ok(own.every(({ remainingPct }) => remainingPct >= 0));
      assert.equal(own.reduce((sum, { remainingPct }) => sum + remainingPct, 0), Math.max(0, own.reduce((sum, { reservation }) => sum + reservation.reservedPct, 0) - used[budget]));
    }
    for (const budget of ["bdg_0", "bdg_1", "bdg_other"]) {
      const check = checkTurn(holdings, on, asking(budget), at("12:00"));
      assert.ok(check.ceiling >= 0 && check.ceiling <= 95);
      assert.equal(check.isHeld, on.used >= check.ceiling);
    }
  }
});
