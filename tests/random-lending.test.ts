import assert from "node:assert/strict";
import { test } from "node:test";

import { divisionView } from "../src/api/division.ts";
import { withLending, withNewBudget, withShares, Refused, type Budgeting, type There } from "../src/budgets/budgets.ts";
import { budgetFor, sliceOn, UNASSIGNED } from "../src/budgets/division.ts";
import { expectedOf, type Held } from "../src/budgets/waiting.ts";
import { isDownToReserve } from "../src/budgets/payments.ts";
import { decide, gateOf, openNow } from "../src/decisions/decisions.ts";
import type { GoingClaim, SliceNow, Standing } from "../src/decisions/standing.ts";
import type { AccountReadings } from "../src/sources/xolotl.ts";
import { DAY, INTERVAL, MINUTE, WEEK, type Interval, type Limit, type Seconds, type Usage } from "../src/pools/types.ts";
import { Store, type Person } from "../src/store/store.ts";
import { close } from "./running.ts";
import { MONDAY, used } from "./told.ts";
import { wired, type Wired } from "./wired.ts";

const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const satisfies Limit;
const POOL = "claude/7d";
const THERE: There = { pools: new Map([[POOL, "Claude"]]), sources: new Set() };
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const END = MONDAY + 9 * DAY;
/** US dollars that one percent takes. */
const TAKES = 14;
const SHARES = { shop: 40, "shop/one": 25, docs: 20, tools: 10 };
const OWNERS = ["shop", "shop/one", "docs", "tools", UNASSIGNED];

/** A provider that is used while the test goes on. It counts exactly and says whole percents. */
class Provider {
  readonly #intervals: Interval[] = [];
  readonly #readings: { readonly at: Seconds; readonly used: number; readonly resetsAt: Seconds }[] = [];
  level = 0;
  add(start: Seconds, usage: readonly Usage[], outside: number, isRead: boolean): void {
    if ((start - MONDAY) % WEEK === 0) this.level = 0;
    this.level += usage.reduce((sum, { price }) => sum + price, 0) / TAKES + outside;
    this.#intervals.push({ start, usage });
    if (isRead) this.#readings.push({ at: start + INTERVAL - MINUTE, used: Math.min(100, Math.floor(this.level + 1e-9)), resetsAt: MONDAY + (Math.floor((start - MONDAY) / WEEK) + 1) * WEEK });
  }
  #accounts(at: Seconds): AccountReadings[] {
    const last = this.#readings.findLast((one) => one.at <= at);
    return last === undefined ? [] : [{ provider: "claude", account: "claude-1", readings: [{ ...LIMIT, ...last }] }];
  }
  readonly source = {
    accounts: async () => this.#accounts(Infinity).map((one) => ({ ...one, heldResets: null })),
    intervals: async (since: Seconds) => {
      const all = this.#intervals.filter(({ start }) => start >= since).slice(0, 288);
      return { next: all.length === 0 ? since : all.at(-1)!.start + INTERVAL, intervals: all.map((interval) => ({ interval, accounts: this.#accounts(interval.start + INTERVAL) })) };
    },
  };
}

interface Run {
  readonly owner: string;
  readonly thread: string;
  readonly pace: number;
  readonly until: Seconds;
}

for (const seed of (process.env["SEEDS"] ?? "6,11").split(",").map(Number)) {
  test(`in random weeks what is lent is what is borrowed, once, and never what its lender needs ${seed}`, async () => {
    let state = seed * 7919;
    const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
    const oneOf = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;
    let otherState = seed * 104729;
    /** For what came to this test later, so that the rest goes as it did. */
    const otherRandom = (): number => (otherState = (otherState * 48271) % 2147483647) / 2147483647;
    let now = MONDAY;
    const provider = new Provider();
    let claims: GoingClaim[] = [];
    let held: (Held & { readonly owner: string })[] = [];
    const make = (): Wired => wired(new Store(null), provider.source, () => now, () => ({ held, claims }));
    // In the second one everybody keeps their share.
    const [steady, keeping] = [make(), make()];
    const all = [steady, keeping];
    const look = async (broam: Wired): Promise<void> => {
      await broam.pools.read();
      broam.pools.pass();
      broam.standings.refresh();
    };
    for (const { store } of all) store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, now);
    let made = 0;
    const change = (to: readonly Wired[], what: (before: Budgeting) => Parameters<Wired["budgets"]["settingsFor"]>[0]): void => {
      made++;
      for (const { changes, budgets, standings } of to) {
        changes.make(`change-${made}`, "", PERSON, () => ({ settings: budgets.settingsFor(what(budgets.now())), setsLimit: true }));
        standings.refresh();
      }
    };
    for (const [owner, share] of Object.entries(SHARES)) change(all, (before) => withNewBudget(before, { name: owner, owner, product: null, share, covers: [] }, THERE));
    for (const owner of OWNERS) change([keeping], (before) => withLending(before, owner, { lends: false }));

    let runs: Run[] = [];
    let threads = 0;
    const seen = new Set<string>();
    /** How far each budget that never borrows can go past its share: what it was past that when it closed, and what its runs in progress could still use. */
    const kept = new Map<string, { readonly share: number; readonly most: number }>();
    /** How much each owner asks for: some more than their share, some much less. */
    const demand = new Map(OWNERS.map((owner) => [owner, random() < 0.5 ? 0.3 : 1.6]));
    const begin = (owner: string, thread: string): boolean => {
      const { reasons, loans, budget } = decide({ ...steady.standings.now, claims }, { owner, "work-type": null, provider: "claude", model: "claude-opus-5-6", isHeld: true, thread: { workspace: "box", thread } }, []);
      if (reasons.length > 0) return false;
      if (Object.keys(loans).length > 0) claims.push({ workspace: "box", thread, run: thread, after: null, at: now, endedAt: null, budget: budget!, parts: loans, isRunning: true });
      runs.push({ owner, thread, pace: random() * 0.12, until: now + (1 + Math.floor(random() * 20)) * INTERVAL });
      return true;
    };

    for (let step = 0; now < END; step++) {
      const start = now;
      // What runs do until the interval is over.
      const usage = runs.map(({ thread, pace }) => used(thread, pace * TAKES * (0.5 + random())));
      now += INTERVAL;
      provider.add(start, usage, random() < 0.01 ? random() : 0, random() < 0.97);
      runs = runs.filter(({ thread, until }) => {
        if (until > now) return true;
        claims = claims.map((claim) => (claim.thread === thread ? { ...claim, endedAt: now - 1, isRunning: false } : claim));
        return false;
      });
      if (start === MONDAY + 7 * DAY) seen.add("a new week");
      if (step % 3 !== 0) continue;

      await look(steady);
      claims = claims.filter((claim) => steady.standings.now.claims.some(({ thread }) => thread === claim.thread));
      if (random() < 0.01) {
        await look(keeping);
        try {
          if (random() < 0.5) change(all, (before) => withShares(before, [{ target: { kind: "budget", budget: oneOf(["docs", "tools", "shop/one"]) }, pool: null, share: Math.floor(5 + random() * 20) }], THERE));
          else {
            const [owner, lends] = [oneOf(OWNERS), random() < 0.7];
            change([steady], (before) => withLending(before, owner, { lends }));
          }
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
        }
      }
      if (otherRandom() < 0.02) {
        // One that borrows keeps what it has, and gets no more of it.
        const [owner, neverBorrows] = [OWNERS[Math.floor(otherRandom() * OWNERS.length)]!, otherRandom() < 0.6];
        change([steady], (before) => withLending(before, owner, { "never-borrows": neverBorrows }));
      }
      check(steady, `step ${step}`);

      // Each thread that begins now says what it is for, and so does everybody else know it.
      held = held.filter((one) => !begin(one.owner, one.thread));
      for (const owner of OWNERS) {
        if (random() > 0.12 * demand.get(owner)! || held.length > 12) continue;
        const thread = `${owner}#${++threads}`;
        for (const { store, labels } of all) {
          store.saveThreads([{ workspace: "box", id: thread, project: "p", title: thread, parent: null, group: null, latestRun: "run", latestRunAt: now }]);
          store.saveSessions("box", thread, "run", [thread], now);
          labels.say("box", thread, { owner }, PERSON);
        }
        if (!begin(owner, thread)) held.push({ workspace: "box", thread, provider: "claude", model: "claude-opus-5-6", goesOn: true, owner });
      }

      if (step % 30 === 0) {
        await look(keeping);
        // A loan changes no charge, and with nobody lending a budget is closed once its share is used, and open until then.
        const [with_, without] = [steady.standings.now.pools.get(POOL), keeping.standings.now.pools.get(POOL)];
        for (const [budget, { used: percent, share, ordinary }] of without?.slices ?? []) {
          assert.equal(percent, with_!.slices.get(budget)!.used);
          const { reasons } = gateOf(keeping.standings.now, budget, POOL);
          assert.equal(reasons.some(({ kind }) => kind === "budget"), without!.resetsAt !== null && ordinary >= share - 1e-9);
          assert.equal(reasons.some(({ text }) => /borrowed/u.test(text)), false);
        }
        assert.ok([...(without?.slices.values() ?? [])].every(({ shown, back }) => shown.lent === 0 && back === 0));
      }
    }
    for (const what of ["a loan", "a loan of two", "a lender that came back", "a turn that ended", "a time that is an estimate", "a budget that never borrows closed", "a new week"]) assert.ok(seen.has(what), `${what} never happened`);

    function check({ standings, budgets, store }: Wired, what: string): void {
      const stand: Standing = standings.now;
      const pool = stand.pools.get(POOL);
      if (pool === undefined) return;
      const { division } = budgets.now();
      const view = divisionView({ now, corrections: [], standing: stand, covers: new Map(), revision: 0 });
      const own = view.budgets.map((budget) => budget.pools[0]!.own);
      const tenths = (percents: readonly number[]): number => percents.reduce((sum, one) => sum + Math.round(one * 10), 0);
      // What a page shows adds up as it is shown.
      const shown = view.pools[0]!;
      assert.equal(tenths([...own.map((one) => one.used), shown.outside ?? 0, shown["before-measuring"], shown["not-divided"]]), tenths([shown.used ?? 0]), what);
      for (const { loan, share, used: percent } of own) {
        if (loan === null) continue;
        if (loan.from.length > 0) assert.equal(tenths(loan.from.map(({ lent }) => lent)), tenths([loan.borrowed]), what);
        assert.ok(loan["open-now"] <= loan["by-the-reset"], what);
        assert.ok(tenths([loan.borrowed]) <= Math.max(0, tenths([percent]) - tenths([share])), what);
      }
      const lentBy = view.budgets.map(({ id }) => own.flatMap(({ loan }) => loan?.from ?? []).filter(({ budget }) => budget === id).reduce((sum, { lent }) => sum + Math.round(lent * 10), 0));
      assert.deepEqual(own.map(({ lent }) => Math.round(lent * 10)), lentBy, what);
      const { resetsAt, beganAt, lending } = pool;
      if (resetsAt === null || lending === null || pool.forecast === null) return;

      // By a count of the test's own: what each leaves by its pace, and what it lends of that.
      const measured = stand.measured.pools[0]!;
      const { to, from } = measured.state!.present!;
      const passed = (to - beganAt!) / WEEK;
      const waiting = new Map<string, number>();
      for (const one of held) waiting.set(budgetFor(division, { owner: one.owner }), (waiting.get(budgetFor(division, { owner: one.owner })) ?? 0) + expectedOf(pool.expected, null, one.model));
      let [canLend, loans] = [0, 0];
      for (const [budget, slice] of pool.slices) {
        const share = sliceOn(division, budget, POOL);
        const { ordinary } = slice;
        loans += Math.max(0, ordinary - share);
        const work = measured.charges.filter(({ session }) => budgetFor(division, { owner: session!.split("#")[0]! }) === budget).reduce((sum, charge) => sum + charge.work * (1 - (charge.paid ?? 0) / charge.percent || 1), 0);
        const needs = to === from ? 0 : (work / measured.state!.present!.workPerPercent!) * ((resetsAt - to) / (to - from));
        const expected = Math.max(0, share - ordinary - needs - (waiting.get(budget) ?? 0));
        if (to - from >= DAY && !division.keeps.has(budget)) canLend += expected * passed ** 2;
        // Nobody lends while it borrows.
        if (ordinary > share + 1e-9) assert.equal(expected, 0);
      }
      const left = pool.reserveLeft!;
      close(lending.can, Math.max(0, Math.min(canLend - loans, 100 - left - pool.used!)), 0.05);
      assert.ok(lending.can === 0 || lending.can + loans <= canLend + 0.05, `${what}: something is lent twice`);
      assert.ok(pool.used! + lending.can <= 100 - left + 1e-9, `${what}: a loan passes the reserve`);

      const gates = [...pool.slices.keys()].map((budget) => gateOf(stand, budget, POOL));
      const isDown = isDownToReserve(pool);
      for (const { budget, state: gate, reopens } of gates) {
        const slice: SliceNow = pool.slices.get(budget)!;
        const isOpen: boolean = (slice.ordinary < slice.share - 1e-9 || openNow(pool, stand, budget) > 1e-9) && (!isDown || slice.back > 1e-9);
        if (division.neverBorrows.has(budget)) {
          assert.equal(openNow(pool, stand, budget), 0, `${what}: ${budget} never borrows`);
          if (gate === "closed" && reopens !== null) assert.equal(reopens.about, false, `${what}: ${budget} opens at the reset`);
          assert.notEqual(lending.borrower, budget, what);
          if (slice.ordinary >= slice.share) seen.add("a budget that never borrows closed");
          // Nothing begins in it once its share is used, so it goes past that by what its last turns still use.
          const beyond = Math.max(0, slice.ordinary - slice.share);
          const running = runs.filter(({ owner }) => budgetFor(division, { owner }) === budget).reduce((sum, { pace, until }) => sum + (pace * 1.5 * (until - now)) / INTERVAL, 0);
          const before = kept.get(budget);
          const most = before?.share === slice.share ? before.most : beyond + running;
          // A provider says whole percents, so what was charged is off by as much until the next one.
          assert.ok(beyond <= most + 1, `${what}: ${budget} is ${beyond} past its share, and ${most} was under way`);
          if (slice.ordinary < slice.share) kept.delete(budget);
          else kept.set(budget, { share: slice.share, most });
        } else kept.delete(budget);
        assert.equal(gate, !isOpen ? "closed" : pool.narrowed.has(budget) ? "narrowed" : "open", `${what}: ${budget}`);
        if (reopens === null) continue;
        const at = Date.parse(reopens.at) / 1000;
        assert.ok(at > now && at <= resetsAt && reopens.about === at < resetsAt, `${what}: ${budget} opens at ${reopens.at}`);
        if (reopens.about) seen.add("a time that is an estimate");
      }
      assert.ok(gates.filter(({ budget }) => openNow(pool, stand, budget) > 0).length <= 1, `${what}: two borrow at once`);
      assert.ok(gates.filter(({ reopens }) => reopens?.about).length <= 1, `${what}: two are next`);

      // What came back is never more than the reserve, nor than its lender's share.
      const back = store.paidBack(LIMIT);
      assert.ok(back.reduce((sum, { percent }) => sum + percent, 0) <= pool.reserve + 1e-6, what);
      if (back.length > 0) seen.add("a lender that came back");
      if (loans > 0.1) seen.add("a loan");
      if (own.some(({ loan }) => (loan?.from.length ?? 0) > 1)) seen.add("a loan of two");
      if (lending.borrower === null && loans > 0.1) seen.add("a turn that ended");
    }
  });
}
