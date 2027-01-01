import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { asXolotl, charged, close, running, stateOf, total, workedOut } from "../../tests/running.ts";
import { MONDAY, told, used, type Story, type Told } from "../../tests/told.ts";
import { coursesOf, forecastOf, sumsOf } from "./forecast.ts";
import type { MeasuredPeriod } from "./measure.ts";
import { DAY, HOUR, INTERVAL, WEEK, type Limit, type Seconds, type Usage } from "./types.ts";

const weekly = (window: string): Limit & { readonly length: Seconds } => ({ provider: "claude", account: "claude-1", window, length: WEEK });
const [CLAUDE, FABLE, SONNET] = [weekly("7d"), weekly("7d-fable"), weekly("7d-sonnet")];
const fable = (session: string, price: number): Usage => used(session, price, { model: "claude-fable-5-2" });
const sonnet = (session: string, price: number): Usage => used(session, price, { model: "claude-sonnet-5-6" });

/** What one percent of Claude's week takes, in US dollars. Fable's week has half as much. */
const TAKES = 10;
const CLAIM = MONDAY + 3 * DAY + 2 * HOUR;
/** In each hour a quarter of a percent of Claude's week without Fable, and as much with it. */
const WORK = (): Usage[] => [used("a", 2.5 / 12), fable("b", 2.5 / 12)];

interface Claimed extends Partial<Story> {
  /** When somebody claimed a Fable reset. */
  readonly claims?: readonly Seconds[];
  /** What was used of Fable outside Broam, in percent of Claude's week for each interval. */
  readonly elsewhere?: number;
  /** What the claim leaves of Claude's week, where it is not all but what Fable used. */
  readonly leaves?: number;
}
/** Claude's week and Fable's, as the provider would tell them: a claimed Fable reset begins Fable's week anew and gives back what it used of Claude's. */
function toldOf({ claims = [CLAIM], work = WORK, elsewhere = 0, leaves, ...story }: Claimed = {}): Map<Limit, Told> {
  const common = { from: MONDAY, to: MONDAY + WEEK + 2 * DAY, work, ...story };
  const byFable = (from: Seconds, to: Seconds): number => {
    let sum = 0;
    for (let start = from; start < to; start += INTERVAL) sum += work(start).reduce((all, { model, price }) => all + (model === "claude-fable-5-2" ? price / TAKES : 0), elsewhere);
    return sum;
  };
  const back = claims.map((start, index) => ({ start, resetsAt: MONDAY + WEEK, used: (before: number) => leaves ?? before - byFable(claims[index - 1] ?? MONDAY, start) }));
  const ofFable = (one: (start: Seconds) => readonly Usage[]) => (start: Seconds): readonly Usage[] => one(start).filter(({ model }) => model === "claude-fable-5-2");
  return new Map<Limit, Told>([
    [CLAUDE, told({ ...common, weeks: [{ start: MONDAY }, ...back, { start: MONDAY + WEEK }], outside: () => elsewhere, takes: () => TAKES })],
    [FABLE, told({ ...common, work: ofFable(work), weeks: [{ start: MONDAY }, ...claims.map((start) => ({ start })), ...(claims.length === 0 ? [{ start: MONDAY + WEEK }] : [])], outside: () => 2 * elsewhere, takes: () => TAKES / 2 })],
  ]);
}
/** Claude's week as Broam has it at a time. */
async function weekAt(stories: ReadonlyMap<Limit, Told>, now: Seconds) {
  let at = MONDAY + HOUR;
  const broam = running(asXolotl(stories, () => at), () => at);
  await broam.look();
  at = now;
  await broam.look();
  const state = stateOf(broam);
  return { broam, state, week: state.present ?? assert.fail(state.status) };
}
const of = ({ charges }: MeasuredPeriod, session: string): number => charges.reduce((sum, one) => (one.session === session ? sum + one.percent : sum), 0);
/** Where the week lands when nothing closes. */
const landing = (state: Awaited<ReturnType<typeof weekAt>>["state"]) => {
  const budgetOf = ({ session }: { readonly session: string | null }): string => session!;
  return forecastOf(coursesOf(state, sumsOf(state.present!.charges, budgetOf), null, budgetOf)!);
};

suite("after a claimed Fable reset, Claude's week", () => {
  for (const [name, now] of [["in the interval of the claim", CLAIM + 3 * 60], ["a day later", CLAIM + DAY], ["just before its reset", MONDAY + WEEK - HOUR]] as const) {
    test(`goes on without what Fable had used, ${name}`, async () => {
      const [claimed, without] = [await weekAt(toldOf(), now), await weekAt(toldOf({ claims: [] }), now)];
      const gone = without.state.used! - claimed.state.used!;
      assert.ok(Math.abs(gone - 18.5) <= 1, `${gone} points were given back`);
      assert.deepEqual([claimed.week.start, claimed.week.from, claimed.week.resetsAt], [without.week.start, without.week.from, without.week.resetsAt]);
      assert.deepEqual(claimed.broam.store.periodsOf(CLAUDE), []);
      close(of(claimed.week, "a"), of(without.week, "a"), 1.5);
      close(of(claimed.week, "b"), of(without.week, "b") - gone, 1.5);
      assert.ok((claimed.week.outside ?? 0) < 1);
      close(total(claimed.week) + claimed.state.notDivided, claimed.state.used!);
      // What one percent takes, and the pace of each budget, are what they would be without the claim.
      close(claimed.week.workPerPercent!, without.week.workPerPercent!, 0.3);
      const [lands, would] = [landing(claimed.state), landing(without.state)];
      for (const session of ["a", "b"]) close(lands.budgets.get(session)!.pace * WEEK, would.budgets.get(session)!.pace * WEEK, 3);
      close(lands.pool.forecast, would.pool.forecast - gone, 3);
    });
  }

  test("is the same week also when Fable had used nearly all of it", async () => {
    const work = (start: Seconds): Usage[] => [fable("b", 5 / 12), ...(start < MONDAY + 2 * HOUR ? [used("a", 3 / 12)] : [])];
    const { week, state } = await weekAt(toldOf({ work }), CLAIM + HOUR);
    assert.equal(week.start, MONDAY);
    assert.ok(state.used! <= 1 && of(week, "b") <= 1, "what was done since the claim");
  });

  test("gives back twice when two resets are claimed", async () => {
    const claims = [CLAIM, CLAIM + 2 * DAY];
    const { week, state } = await weekAt(toldOf({ claims }), claims[1]! + DAY);
    assert.equal(week.start, MONDAY);
    close(of(week, "a"), 0.25 * (6 * 24 + 2), 1.5);
    close(of(week, "b"), 0.25 * 24, 1.5);
    close(total(week) + state.notDivided, state.used!);
  });

  test("first gives back Fable's use from outside, and never what others used", async () => {
    const { week } = await weekAt(toldOf({ elsewhere: 0.2 / 12 }), CLAIM + INTERVAL);
    close(of(week, "a"), 0.25 * 74, 1.5);
    assert.ok(of(week, "b") < 0.5 && (week.outside ?? 0) < 1, `${of(week, "b")} and ${week.outside}`);
  });

  test("keeps on Fable's work what the provider did not give back of it", async () => {
    const { week } = await weekAt(toldOf({ leaves: 25 }), CLAIM + INTERVAL);
    close(of(week, "a"), 0.25 * 74, 1.5);
    close(of(week, "b"), 25 - 0.25 * 74, 1.5);
  });

  test("counts what was done while nobody could read the provider", async () => {
    const isRead = (at: Seconds): boolean => at < CLAIM - HOUR || at > CLAIM + 6 * HOUR;
    const { week } = await weekAt(toldOf({ isRead }), CLAIM + DAY);
    assert.equal(week.start, MONDAY);
    close(of(week, "a"), 0.25 * 98, 1.5);
    close(of(week, "b"), 0.25 * 24, 1.5);
    close(week.workPerPercent!, TAKES, 0.5);
  });

  test("is the same week also before anybody has read Fable's own again", async () => {
    const stories = toldOf();
    stories.set(FABLE, toldOf({ isRead: (at) => at < CLAIM || at > CLAIM + HOUR }).get(FABLE)!);
    for (const now of [CLAIM + 3 * INTERVAL, CLAIM + 2 * HOUR]) {
      const { week, broam } = await weekAt(stories, now);
      assert.deepEqual([week.start, broam.store.periodsOf(CLAUDE)], [MONDAY, []]);
      close(of(week, "b"), 0.25 * ((now - CLAIM) / HOUR), 1);
    }
  });

  test("is settled as one week, and comes out the same however often Broam looks", async () => {
    const stories = toldOf();
    let now = CLAIM - HOUR;
    const [steady, away] = [running(asXolotl(stories, () => now), () => now), running(asXolotl(stories, () => now), () => now)];
    await Promise.all([steady.look(), away.look()]);
    for (; now < CLAIM + HOUR; now += INTERVAL / 2) await steady.look();
    for (; now < MONDAY + WEEK + HOUR; now += 5 * HOUR) await steady.look();
    await Promise.all([steady.look(), away.look()]);
    const [settled, ...more] = steady.store.periodsOf(CLAUDE);
    assert.deepEqual([settled!.start, settled!.end, more], [MONDAY, MONDAY + WEEK, []]);
    close(total(settled!), settled!.divided);
    assert.deepEqual(steady.store.periodsOf(FABLE).map(({ start }) => start), [MONDAY], "Fable's own began anew");
    assert.deepEqual([away.store.periodsOf(CLAUDE), workedOut(away)], [steady.store.periodsOf(CLAUDE), workedOut(steady)]);
  });

  test("gives back Fable's use alone when Sonnet has a limit too", async () => {
    const work = (): Usage[] => [...WORK(), sonnet("c", 2 / 12)];
    const stories = toldOf({ work }).set(SONNET, told({ from: MONDAY, to: MONDAY + WEEK, weeks: [{ start: MONDAY }], work: () => [sonnet("c", 2 / 12)], takes: () => TAKES / 2 }));
    const { week } = await weekAt(stories, CLAIM + INTERVAL);
    close(of(week, "c"), 0.2 * 74, 1.5);
    assert.ok(of(week, "b") < 0.5);
  });
});

suite("Claude's week begins anew", () => {
  const anew = async (stories: ReadonlyMap<Limit, Told>, now = CLAIM + HOUR): Promise<void> => {
    const { week, broam } = await weekAt(stories, now);
    assert.ok(week.start >= CLAIM && week.start <= CLAIM + INTERVAL, `it began ${week.start - CLAIM} seconds after the reset`);
    assert.ok(charged(week) <= 1.5);
    assert.deepEqual(broam.store.periodsOf(CLAUDE).map(({ start }) => start), [MONDAY]);
  };

  test("when the provider refills everything and goes on naming the same reset", () => anew(toldOf({ leaves: 0 })));

  test("when it falls and Fable's does not", async () => {
    const stories = toldOf({ leaves: 0.5 });
    await anew(stories.set(FABLE, toldOf({ claims: [] }).get(FABLE)!));
  });

  test("when a reset of the whole week is claimed", async () => {
    const weeks = [{ start: MONDAY }, { start: CLAIM }];
    const common = { from: MONDAY, to: MONDAY + WEEK, weeks };
    await anew(new Map<Limit, Told>([[CLAUDE, told({ ...common, work: WORK })], [FABLE, told({ ...common, work: () => [fable("b", 4 / 12)], takes: () => TAKES / 2 })]]));
  });
});

test("whatever is given back and whenever it is read, everything adds up, and the others keep what they used", async () => {
  let seed = 11;
  const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let round = 0; round < 12; round++) {
    const claims = Array.from({ length: 1 + Math.floor(random() * 3) }, () => MONDAY + DAY + Math.floor(random() * 5 * DAY)).sort((one, other) => one - other);
    const lost = MONDAY + random() * 6 * DAY;
    const usage = new Map<Seconds, Usage[]>();
    for (let start = MONDAY; start < MONDAY + WEEK + 2 * DAY; start += INTERVAL) usage.set(start, random() < 0.5 ? [used("a", random() * 0.5), fable("b", random() * 0.7)] : []);
    const elsewhere = round % 2 === 0 ? 0 : random() * 0.01;
    const stories = toldOf({ claims, work: (start) => usage.get(start) ?? [], elsewhere, isRead: (at) => at < lost || at > lost + 5 * HOUR });
    let now = MONDAY + 5 * HOUR;
    const broam = running(asXolotl(stories, () => now), () => now);
    for (; now < MONDAY + WEEK; now += 7 * HOUR) {
      await broam.look();
      const state = stateOf(broam);
      const week = state.present!;
      assert.equal(week.start, MONDAY);
      close(total(week) + state.notDivided, state.used!);
      assert.ok(week.charges.every(({ percent }) => percent >= 0) && week.outside! >= 0 && week.before >= 0);
      // Use from elsewhere is some of it taken for a smaller allowance, which charges the others too much as long as it is there.
      if (elsewhere === 0) close(of(week, "a"), [...usage].reduce((sum, [start, all]) => (start + INTERVAL <= now ? sum + (all[0]?.price ?? 0) / TAKES : sum), 0), 2);
    }
  }
});
