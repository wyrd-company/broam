import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { MINUTE, type Seconds } from "../pools/types.ts";
import { borrowersOf, type Borrower, type Work } from "./borrowers.ts";

type Given = Parameters<typeof borrowersOf>[0];
const [ALL, FABLE] = ["claude/7d", "claude/7d-fable"] as const;
/** A pool on which these budgets have used their share, each with what it has borrowed for the size of that. */
const pool = (loads: Record<string, number>, left = 5, id: string = ALL): Given["pools"][number] => ({ id, left, waiting: Object.entries(loads).map(([budget, load]) => ({ budget, load })) });
const work = (budget: string, ...pools: string[]): Work => ({ budget, pools: pools.length === 0 ? [ALL] : pools });
const run = (budget: string, rest: Partial<Given["claims"][number]> = {}): Given["claims"][number] => ({ budget, parts: { [ALL]: 0.5 }, endedAt: null, isRunning: true, ...rest });

/** Goes from one look to the next, as the refreshes do. */
class Looks {
  now: Seconds = MONDAY;
  before: ReadonlyMap<string, Borrower> = new Map();
  look(given: Partial<Omit<Given, "before" | "now">>, after: Seconds = MINUTE): ReturnType<typeof borrowersOf> {
    this.now += after;
    const next = borrowersOf({ pools: [], works: [], claims: [], ...given, before: this.before, now: this.now });
    this.before = new Map([...next].flatMap(([id, { turn }]) => (turn === null ? [] : [[id, turn]])));
    return next;
  }
  /** Who has the turn on a pool after a look. */
  who(given: Partial<Omit<Given, "before" | "now">>, after?: Seconds, id: string = ALL): string | null {
    return this.look(given, after).get(id)?.turn?.budget ?? null;
  }
}

suite("whose turn it is to borrow", () => {
  test("a budget that has nothing to do does not stand in the way of one that has, for all of the week", () => {
    const looks = new Looks();
    const pools = [pool({ done: 0.003, busy: 0.2 })];
    assert.equal(looks.who({ pools: [pool({ done: 0.003 })] }), "done", "while nobody waits, a person's next message goes ahead");
    assert.equal(looks.who({ pools }), "done");
    assert.equal(looks.who({ pools, works: [work("busy")] }), "busy");
    assert.equal(looks.who({ pools }, 60 * MINUTE), "busy", "nobody has work, so it stays where it is");
  });

  test("a budget keeps its turn while a run of its is on a loan, and for five minutes after the last one", () => {
    const looks = new Looks();
    const given = { pools: [pool({ a: 0.1, b: 0 })], works: [work("b")] };
    looks.who({ ...given, works: [work("a")] });
    assert.equal(looks.who({ ...given, claims: [run("a")] }), "a");
    assert.equal(looks.who({ ...given, claims: [run("a")] }, 90 * MINUTE), "a");
    // The turns of one thread follow each other with short gaps.
    for (let gap = 0; gap < 5; gap++) {
      const endedAt = looks.now + MINUTE;
      assert.equal(looks.who({ ...given, claims: [run("a", { endedAt, isRunning: false })] }, 3 * MINUTE), "a");
      assert.equal(looks.who({ ...given, claims: [run("a", { endedAt, isRunning: false })] }, 2 * MINUTE), "a", "what is known of the end is forgotten once the interval is counted");
      assert.equal(looks.who({ ...given, claims: [run("a")] }), "a");
    }
    const endedAt = looks.now;
    assert.equal(looks.who({ ...given, claims: [run("a", { endedAt, isRunning: false })] }, 4 * MINUTE), "a");
    assert.equal(looks.who(given, MINUTE), "b");
  });

  test("a run on a server that is gone keeps no turn", () => {
    const looks = new Looks();
    const given = { pools: [pool({ a: 0, b: 0.1 })], works: [work("b")] };
    looks.who({ ...given, works: [work("a")] });
    assert.equal(looks.who({ ...given, claims: [run("a")] }), "a");
    assert.equal(looks.who({ ...given, claims: [run("a", { isRunning: false })] }, 4 * MINUTE), "a");
    assert.equal(looks.who({ ...given, claims: [run("a", { isRunning: false })] }), "b");
  });

  test("ends once nothing is left, and the next one opens at 1%: the one that has borrowed least", () => {
    const looks = new Looks();
    const works = [work("a"), work("b"), work("c")];
    assert.equal(looks.who({ pools: [pool({ a: 0, b: 0.1, c: 0.2 }, 1)], works }), "a");
    assert.equal(looks.who({ pools: [pool({ a: 0.1, b: 0.1, c: 0.2 }, 0.3)], works, claims: [run("a")] }), "a");
    assert.equal(looks.who({ pools: [pool({ a: 0.3, b: 0.1, c: 0.2 }, 0)], works, claims: [run("a")] }), null);
    assert.equal(looks.who({ pools: [pool({ a: 0.3, b: 0.1, c: 0.2 }, 0.9)], works }), null);
    const next = looks.look({ pools: [pool({ a: 0.3, b: 0.1, c: 0.2 }, 0.9)], works }).get(ALL)!;
    assert.deepEqual([next.first, next.isKept], ["b", false]);
    assert.equal(looks.who({ pools: [pool({ a: 0.3, b: 0.1, c: 0.2 }, 1)], works }), "b");
  });

  test("one whose work does not go on comes after the others, and gets another turn once one of them has used its own", () => {
    const looks = new Looks();
    const given = { pools: [pool({ stuck: 0, b: 0.5, c: 0.1 })], works: [work("stuck"), work("b"), work("c")] };
    assert.equal(looks.who(given), "stuck");
    assert.equal(looks.who(given, 4 * MINUTE), "stuck");
    assert.equal(looks.who(given), "c");
    // C does not use it either, so B is the only one that had none.
    assert.equal(looks.who(given, 5 * MINUTE), "b");
    assert.equal(looks.who(given, 5 * MINUTE), "stuck", "all of them had one, and it is the longest ago for this one");
    assert.equal(looks.who(given, 5 * MINUTE), "c");
    assert.equal(looks.who({ ...given, claims: [run("c")] }), "c");
    assert.equal(looks.who(given, 6 * MINUTE), "stuck", "what was passed over is forgotten once somebody has used the turn");
  });

  test("something that was sent and never became a run keeps the turn for five minutes after it was given, and no longer", () => {
    const looks = new Looks();
    const pools = [pool({ a: 0, b: 0.5 })];
    assert.equal(looks.who({ pools, works: [work("a"), work("b")] }), "a");
    // Broam goes on with the thread at once, so it is not held any more, and nobody ever sees its run.
    const sent = { pools, works: [work("b")], claims: [run("a", { isRunning: false })] };
    for (let minute = 1; minute < 5; minute++) assert.equal(looks.who(sent), "a", `minute ${minute}`);
    assert.equal(looks.who(sent), "b", "the claim lives for five more minutes, and its room stays set aside");
  });

  test("a run that ended before its budget got the turn is no use of it", () => {
    const looks = new Looks();
    const works = [work("a"), work("b")];
    const claims = [run("a", { endedAt: MONDAY, isRunning: false })];
    const pools = [pool({ a: 0, b: 0.5 })];
    assert.equal(looks.who({ pools, works, claims }), "a");
    assert.equal(looks.who({ pools, works, claims }, 4 * MINUTE), "a");
    assert.equal(looks.who({ pools, works, claims }), "b");
  });

  test("one that has nothing any more that would go on gives its turn to another at once", () => {
    const looks = new Looks();
    const pools = [pool({ a: 0, b: 0.5 })];
    assert.equal(looks.who({ pools, works: [work("a"), work("b")] }), "a");
    // The last look at its thread found that it does not go on.
    assert.equal(looks.who({ pools, works: [work("b")] }), "b");
  });

  test("two budgets that each need two pools of one account do not wait for each other", () => {
    const looks = new Looks();
    const pools = (one: Record<string, number>, other: Record<string, number>): Given["pools"] => [pool(one, 5), pool(other, 5, FABLE)];
    // On each of the pools another one has borrowed less.
    const both = pools({ a: 0, b: 0.5 }, { a: 0.5, b: 0 });
    const works = [work("a", ALL, FABLE), work("b", ALL, FABLE)];
    assert.deepEqual([looks.who({ pools: both, works }), looks.before.get(FABLE)!.budget], ["a", "a"]);
    // C has borrowed less on the second one, and A would have the first for nothing if C got that.
    const third = new Looks();
    third.look({ pools: pools({ a: 0, b: 0.5 }, { a: 0.5, c: 0 }), works: [work("a", ALL, FABLE), work("c", FABLE)] });
    assert.deepEqual([...third.before.values()].map(({ budget }) => budget), ["a", "a"]);
    // The same when each has the turn on one of them already and could not use it.
    const crossed = new Looks();
    crossed.before = new Map([[ALL, { budget: "b", since: MONDAY - 60 * MINUTE, usedAt: null, passed: [] }], [FABLE, { budget: "a", since: MONDAY - 60 * MINUTE, usedAt: null, passed: [] }]]);
    const who = crossed.who({ pools: both, works });
    assert.equal(crossed.before.get(FABLE)!.budget, who);
    // While A works on one of them, B cannot have both, and so it keeps the other from nobody.
    const busy = new Looks();
    const three = pools({ a: 0, b: 0.5 }, { a: 0.5, b: 0, c: 0.9 });
    busy.look({ pools: three, works: [work("a", ALL)] });
    assert.equal(busy.before.get(FABLE)!.budget, "b");
    assert.equal(busy.who({ pools: three, works: [work("b", ALL, FABLE), work("c", FABLE)], claims: [run("a")] }, MINUTE, FABLE), "c");
  });

  test("a pool on which nothing can be borrowed gives nobody a turn that needs it", () => {
    const looks = new Looks();
    const pools = [pool({ a: 0, b: 0.5 }), pool({ a: 0 }, 0.5, FABLE)];
    assert.equal(looks.who({ pools, works: [work("a", ALL, FABLE), work("b")] }), "b");
  });

  test("whenever something would go on and 1% can be borrowed, some budget uses the turn within ten minutes, whatever fails", () => {
    let state = 11;
    const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
    const budgets = ["a", "b", "c", "d"];
    for (let round = 0; round < 60; round++) {
      const looks = new Looks();
      /** Until when each budget has a run, and what waits in it: whether it needs both pools, and whether it goes on when it could. */
      const runs = new Map<string, { until: Seconds; parts: Record<string, number> }>();
      const held = new Map<string, { needs: string[]; isStuck: boolean; stuckUntil: Seconds }>();
      const loads = [new Map(budgets.map((id) => [id, random()])), new Map(budgets.map((id) => [id, random()]))];
      let idleSince: Seconds | null = null;
      for (let minute = 0; minute < 600; minute++) {
        for (const id of budgets) {
          if (!held.has(id) && !runs.has(id) && random() < 0.03) held.set(id, { needs: [[ALL], [FABLE], [ALL, FABLE]][Math.floor(random() * 3)]!, isStuck: random() < 0.3, stuckUntil: 0 });
          if (held.has(id) && random() < 0.01) held.delete(id);
        }
        const now = looks.now + MINUTE;
        const works = [...held].filter(([, { stuckUntil }]) => stuckUntil <= now).map(([budget, { needs }]) => ({ budget, pools: needs }));
        const claims = [...runs].map(([budget, { until, parts }]) => ({ budget, parts, endedAt: until <= now ? until : null, isRunning: until > now }));
        looks.look({ pools: loads.map((load, index) => pool(Object.fromEntries(load), 5, [ALL, FABLE][index])), works, claims });
        for (const [id, { until }] of [...runs]) if (until <= now) runs.delete(id);
        const running = (): string[] => [...runs.keys()];
        for (const [id, one] of [...held]) {
          if (!one.needs.every((on) => looks.before.get(on)?.budget === id)) continue;
          if (one.isStuck) one.stuckUntil = now + 10 * MINUTE;
          else {
            held.delete(id);
            runs.set(id, { until: now + Math.floor(random() * 40 * MINUTE), parts: Object.fromEntries(one.needs.map((on) => [on, 0.5])) });
          }
        }
        for (const id of [ALL, FABLE]) assert.ok(running().filter((budget) => runs.get(budget)!.parts[id] !== undefined).length <= 1, "one at a time");
        const wouldGoOn = [...held.values()].some(({ isStuck }) => !isStuck);
        idleSince = running().length > 0 || !wouldGoOn ? null : (idleSince ?? now);
        assert.ok(idleSince === null || now - idleSince <= 10 * MINUTE, `round ${round}, minute ${minute}`);
      }
    }
  });
});
