import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE, CODEX, CombinedWorld } from "../../tests/combined-world.ts";
import { close } from "../../tests/running.ts";
import { claim } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import type { Release } from "../allowances/releases.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../pools/types.ts";
import { UNASSIGNED_BUDGET } from "../store/budget-tables.ts";
import type { StoredRunSpan } from "../turns/types.ts";
import { Reporting } from "./reporting.ts";

/** A world with threads `a` and `b`, each for a budget of its own, and `none` for no budget. Nobody lends unless a test has them. */
function world(shares: { readonly a: number; readonly b: number } = { a: 40, b: 20 }, { lends = false, weeks }: { readonly lends?: boolean; readonly weeks?: ConstructorParameters<typeof CombinedWorld>[0] } = {}) {
  const all = new CombinedWorld(weeks);
  const { budgeting } = all;
  const [a, b] = [budgeting.epic("A", shares.a, { threadGroup: "a", lends }), budgeting.epic("B", shares.b, { threadGroup: "b", lends })];
  budgeting.change((edit) => edit.update(UNASSIGNED_BUDGET, { lends }));
  for (const id of ["a", "b", "none"]) budgeting.thread(id, id === "none" ? {} : { group: id });
  return Object.assign(all, { a, b });
}
const release = (to: Release["to"], amount: number, rest: Partial<Release> = {}): Release => ({ id: "release-1", item: "ready-1", to, limit: null, amount, at: MONDAY, endedAt: null, idleSince: null, hasRun: true, launch: "launch-1", ...rest });

suite("what was used in the last seven days", () => {
  test("adds up every provider, by the budget of each thread, and ages out", () => {
    const all = world(undefined, { weeks: { claude: { limit: CLAUDE }, codex: { limit: CODEX } } });
    all.use({ a: 30, none: 5 });
    all.use({ a: 20 }, { provider: "codex" });
    assert.deepEqual([all.combined().capacity, all.spent(all.a), all.spent(UNASSIGNED_BUDGET), all.combined().used], [2000, 50, 5, 55]);
    all.pass(WEEK - INTERVAL);
    assert.equal(all.spent(all.a), 20, "the first interval is more than seven days old");
    all.pass(INTERVAL);
    assert.equal(all.spent(all.a), 0);
  });

  test("a reset of one provider takes nothing off it", () => {
    const all = world();
    all.use({ a: 300 });
    all.week().ended.push({ end: MONDAY + HOUR, resetsAt: MONDAY + HOUR });
    all.read(0, { at: MONDAY + HOUR + 60, resetsAt: MONDAY + HOUR + WEEK });
    all.pass(2 * HOUR);
    assert.equal(all.spent(all.a), 300);
  });

  test("a closed budget says when enough will have aged out", () => {
    const all = world({ a: 10, b: 20 });
    all.use({ a: 60 });
    all.pass(DAY);
    all.use({ a: 50 });
    const { spent, opensAt } = all.combined().budgets.get(all.a)!;
    assert.deepEqual([spent, opensAt], [110, MONDAY + WEEK + 1], "without the first $60, $50 of $100 are left");
    assert.equal(all.combined().budgets.get(all.b)!.opensAt, null);
  });

  test("a request without a price costs what the others of its provider do on average, and the total is an estimate", () => {
    const all = world();
    all.use({ a: 10 }, { tokens: 1000, unpricedTokens: 0 });
    assert.equal(all.combined().isEstimated, false);
    all.use({ a: 0 }, { tokens: 500, unpricedTokens: 500 });
    assert.deepEqual([all.spent(all.a), all.combined().isEstimated], [15, true]);
  });

  test("what closed budgets used counts in Unassigned as far as their share went there", () => {
    const all = world({ a: 10, b: 20 });
    all.use({ a: 250, none: 20 });
    all.budgeting.now = all.now;
    all.budgeting.change((edit) => edit.close(all.a));
    assert.deepEqual([all.spent(UNASSIGNED_BUDGET), all.combined().used, all.combined().budgets.has(all.a)], [120, 270, false]);
  });

  test("another budget for a thread reaches back over all of it at once", () => {
    const all = world();
    all.use({ none: 80 });
    all.store.books.transaction(() => all.store.books.pin({ workspace: "box", thread: "none" }, all.b, "cs_1", all.now));
    assert.deepEqual([all.spent(all.b), all.spent(UNASSIGNED_BUDGET)], [80, 0]);
  });

  test("a sub-slice has what its places used of its budget", () => {
    const all = world();
    const { budgeting } = all;
    const upkeep = budgeting.ongoing("Upkeep", 20, { rules: { "work-types": [], "thread-groups": [], repos: [], projects: [], workspaces: ["lab"], operator: null } });
    const slice = budgeting.change((edit) => edit.upsertSubSlice({ parent: upkeep, name: "Library", share: 25, rules: { repos: [], projects: [{ workspace: "lab", project: "lib" }], workspaces: [] } }));
    budgeting.thread("l1", { workspace: "lab", project: "lib" });
    budgeting.thread("l2", { workspace: "lab", project: "app" });
    all.use({ l1: 50, l2: 30 }, { workspace: "lab", client: "agents/lab" });
    const combined = all.combined();
    assert.deepEqual([combined.budgets.get(upkeep)!.spent, combined.parts.get(slice)!.spent, all.stand().isPartUsedUp(slice)], [80, 50, true]);
  });
});

suite("before anybody knows what capacity there is", () => {
  test("there is none to name, budgets stay open, and everything is counted all the same", () => {
    const all = world(undefined, { weeks: { claude: { limit: CLAUDE, rate: null } } });
    all.use({ a: 500 });
    const combined = all.combined();
    assert.deepEqual([combined.capacity, combined.unlearned, combined.windfalls.size, all.stand().isOpen(all.a), all.spent(all.a)], [null, ["claude/7d"], 0, true, 500]);
    all.week().rate = 10;
    all.use({ a: 1 });
    assert.deepEqual([all.combined().capacity, all.stand().isOpen(all.a)], [1000, false], "and from then on it counts");
  });

  test("a week that has shown nothing yet is left out and named, and never guessed", () => {
    const all = world(undefined, { weeks: { claude: { limit: CLAUDE }, codex: { limit: CODEX, rate: null } } });
    all.use({ a: 1 });
    assert.deepEqual([all.combined().capacity, all.combined().unlearned], [1000, ["codex/7d"]]);
  });
});

suite("a cut that spares what was used", () => {
  const cut = (all: ReturnType<typeof world>, share: number, isSpared: boolean): void => {
    all.budgeting.now = all.now;
    all.budgeting.change((edit) => edit.setShare(all.a, share, isSpared));
  };
  test("has it count by the larger share, and never counts for the others", () => {
    const all = world({ a: 25, b: 20 });
    all.use({ a: 200 });
    all.pass(INTERVAL);
    cut(all, 15, true);
    const combined = all.combined();
    assert.deepEqual([all.spent(all.a), combined.budgets.get(all.a)!.real, combined.used, Math.round(all.stand().leftOf(all.a)!)], [120, 200, 200, 30], "80% of its share before is 80% of it now");
    all.use({ a: 10 });
    assert.equal(all.spent(all.a), 130, "what comes after the cut counts in full");
  });

  test("another cut that spares nothing does not soften it, and a higher share gives everything back", () => {
    const all = world({ a: 25, b: 20 });
    all.use({ a: 200 });
    all.pass(INTERVAL);
    cut(all, 15, true);
    all.pass(INTERVAL);
    cut(all, 10, false);
    assert.deepEqual([all.spent(all.a), all.stand().isOpen(all.a)], [120, false]);
    all.pass(INTERVAL);
    cut(all, 25, false);
    assert.equal(all.spent(all.a), 200);
  });

  test("without it the whole use counts at once", () => {
    const all = world({ a: 25, b: 20 });
    all.use({ a: 200 });
    all.pass(INTERVAL);
    cut(all, 15, false);
    assert.deepEqual([all.spent(all.a), all.stand().isOpen(all.a)], [200, false]);
  });
});

suite("what pays for a charge", () => {
  test("first an override, then a windfall, then a ready release, then the reserve for a lender, and the budget for the rest", () => {
    const all = world({ a: 40, b: 20 }, { weeks: { claude: { limit: CLAUDE, resetsIn: 49 * HOUR } } });
    all.grant("a", 10);
    all.releases.push(release({ owner: all.a }, 20));
    all.use({ a: 50, b: 5 });
    assert.deepEqual(all.paid, ["override: a $10", "release: a $20"]);
    assert.deepEqual([all.spent(all.a), all.spent(all.b)], [20, 5]);
    // Two hours later the last two days have begun, with much more left than time. That comes before what was released.
    all.pass(2 * HOUR);
    all.read(50);
    all.read(30);
    all.releases.push(release({ owner: all.a }, 7, { id: "release-2", at: all.now }));
    const windfall = all.windfall();
    all.use({ a: windfall + 10 });
    assert.deepEqual(all.paid.slice(2), ["windfall expiring: a $" + windfall]);
    close(all.store.books.paidBy("release").get("release-2")!, 7, 0.01);
    close(all.spent(all.a), 23, 0.02);
  });

  test("stays paid once the override is over or used up, and never counts against the share later", () => {
    const all = world({ a: 5, b: 20 });
    const id = all.grant("a", 30);
    all.use({ a: 20 });
    assert.equal(all.spent(all.a), 0);
    all.store.withdrawOverride(id, all.now);
    all.pass(DAY);
    assert.equal(all.spent(all.a), 0);
    all.use({ a: 20 });
    assert.deepEqual([all.spent(all.a), all.paid], [20, ["override: a $20"]]);
  });

  test("an override covers what its thread started, and ends when its time is up", () => {
    const all = world({ a: 5, b: 20 });
    all.budgeting.thread("child", { parent: "a" });
    all.grant("a", null, { expiresAt: MONDAY + INTERVAL + MINUTE });
    all.use({ child: 20, b: 1 });
    all.use({ child: 20 });
    all.use({ child: 20 });
    assert.deepEqual([all.paid, all.spent(all.a)], [["override: child $40"], 20], "the interval in which it ends is its own yet");
  });

  test("an amount from before capacity was known comes to its part of it", () => {
    const all = world({ a: 5, b: 20 }, { weeks: { claude: { limit: CLAUDE, rate: null } } });
    all.grant("a", null, { amount: 3 });
    all.use({ a: 20 });
    all.week().rate = 10;
    all.use({ a: 20 });
    assert.deepEqual(all.paid, ["override: a $30"], "3% of $1,000");
  });

  test("a question is paid for by itself, before an override of its thread", () => {
    const all = world();
    all.grant("a", 50);
    all.runs.push({ workspace: "box", thread: "a", run: "ask", provider: "claude", kind: "asked", needNumber: 4, needAdmittedAt: MONDAY, beganAt: MONDAY, endedAt: null, beganMs: MONDAY * 1000, endedMs: null } as StoredRunSpan);
    all.use({ a: 8 });
    assert.deepEqual([all.paid, all.spent(all.a)], [["need: a $8"], 0]);
  });

  test("a release pays for the work that it is for alone, and one of a week's windfall on that week alone", () => {
    const all = world(undefined, { weeks: { claude: { limit: CLAUDE }, codex: { limit: CODEX } } });
    all.releases.push(release({ owner: all.a }, 30, { limit: CODEX }));
    all.use({ a: 10, b: 10 });
    all.use({ a: 10, b: 10 }, { provider: "codex" });
    assert.deepEqual([all.paid, all.spent(all.a), all.spent(all.b)], [["release: a $10"], 10, 20]);
    const rooted = world();
    rooted.budgeting.thread("child", { parent: "none" });
    rooted.releases.push(release({ roots: [{ workspace: "box", thread: "none", since: MONDAY }] }, 30, { endedAt: MONDAY + INTERVAL + 1 }));
    rooted.use({ child: 10 });
    rooted.use({ child: 5 });
    rooted.use({ child: 5 });
    assert.deepEqual(rooted.paid, ["release: child $15"], "until the interval in which it ended");
  });

  test("each interval once, whatever is counted again and by whom", () => {
    const all = world({ a: 5, b: 20 });
    all.grant("a", 30);
    all.use({ a: 20 });
    for (const combining of [all.fresh(), all.fresh()]) all.count(combining);
    assert.deepEqual(all.paid, ["override: a $20"]);
    all.use({ a: 20 });
    assert.deepEqual([all.paid, all.spent(all.a)], [["override: a $30"], 10]);
  });

  test("many intervals at once like one after another, as after a stop", () => {
    const play = (isStopped: boolean) => {
      const all = world({ a: 20, b: 20 }, { lends: true });
      all.grant("a", 30);
      for (let hour = 0; hour < 30; hour++) {
        all.budgeting.use(all.now, { a: 20, b: hour % 3 }, { account: CLAUDE.account, client: "agents/box" });
        all.now += INTERVAL;
        if (!isStopped) all.count();
      }
      all.count();
      const combined = all.combined();
      return [all.paid, all.store.books.countedIntervals(0).map(({ lent }) => Object.values(lent).map((usd) => Math.round(usd * 1000))), [...combined.budgets.values()].map(({ spent, lent }) => [Math.round(spent), Math.round(lent)])];
    };
    assert.deepEqual(play(true), play(false));
  });
});

suite("windfalls", () => {
  test("what would expire pays on its week, and is not taken off twice as the week fills", () => {
    const all = world({ a: 5, b: 20 }, { weeks: { claude: { limit: CLAUDE, resetsIn: 24 * HOUR } } });
    all.read(10, { at: MONDAY - 1 });
    close(all.windfall(), 657.1, 0.1);
    all.use({ a: 100 });
    // The provider says ten points more, which are the same hundred dollars.
    all.read(20);
    close(all.windfall(), 557.1 + 0.5, 0.2);
    assert.deepEqual([all.paid, all.spent(all.a), all.stand().isOpen(all.a)], [["windfall expiring: a $100"], 0, true]);
    // Before the next reading, what was used since is taken off as well.
    all.use({ a: 100 });
    all.use({ a: 700 });
    close(all.store.books.payments(0).reduce((sum, { usd }) => sum + usd, 0), 657.1 + 0.5, 1);
  });

  test("an early reset gives back what is still counted from before, until that has aged out", () => {
    const all = world({ a: 40, b: 20 }, { weeks: { claude: { limit: CLAUDE, resetsIn: 3 * DAY } } });
    all.use({ a: 400 });
    all.pass(HOUR);
    const reset = all.now;
    all.week().ended.push({ end: reset, resetsAt: MONDAY + 3 * DAY });
    all.read(0, { resetsAt: reset + WEEK });
    all.pass(INTERVAL);
    assert.deepEqual([all.windfall(), all.stand().isOpen(all.a)], [400, false], "its budget is used up, and the refill lets it on");
    all.use({ a: 150 });
    assert.deepEqual([all.paid, all.windfall(), all.spent(all.a)], [["windfall refill: a $150"], 250, 400]);
    all.pass(MONDAY + WEEK + INTERVAL - all.now);
    assert.equal(all.combined().windfalls.get("claude/7d")!.refill, 0);
  });

  test("the full end of a week gives nothing back, and another reset ends what an early one gave", () => {
    const all = world();
    all.use({ a: 400 });
    all.pass(HOUR);
    all.week().ended.push({ end: all.now, resetsAt: all.now + 30 });
    all.read(0, { resetsAt: all.now + WEEK });
    all.pass(INTERVAL);
    assert.equal(all.windfall(), 0);
  });

  test("never goes into the reserve", () => {
    const all = world({ a: 5, b: 20 }, { weeks: { claude: { limit: CLAUDE, resetsIn: HOUR } } });
    all.read(60, { at: MONDAY - 1 });
    assert.ok(all.windfall() < 300);
    all.read(90);
    assert.equal(all.windfall(), 0);
  });
});

suite("loans", () => {
  test("come from those that have something left, as much of each as it has, and age out with what was borrowed", () => {
    const all = world({ a: 10, b: 20 }, { lends: true });
    all.use({ a: 90 });
    assert.deepEqual(all.store.books.countedIntervals(0)[0]!.lent, {});
    all.use({ a: 40, b: 80 });
    // A has $100 and used $130. B has $120 left of its $200, and Unassigned all of its $600.
    const lent = all.store.books.countedIntervals(0)[1]!.lent;
    assert.deepEqual([Math.round(lent[all.b]! * 10) / 10, Math.round(lent[UNASSIGNED_BUDGET]! * 10) / 10], [5, 25]);
    assert.equal(Math.round(all.combined().budgets.get(all.b)!.lent), 5);
    all.pass(WEEK);
    assert.equal(all.combined().budgets.get(all.b)!.lent, 0);
  });

  test("a lender that comes back to a week at its reserve is paid from there, by what it lent and no more", () => {
    const all = world({ a: 10, b: 20 }, { lends: true });
    all.use({ a: 180 });
    const due = all.combined().budgets.get(all.b)!.lent;
    all.read(91);
    const spent = all.spent(all.b);
    all.use({ b: due + 30 });
    assert.deepEqual(all.paid.map((one) => one.split("$")[0]), ["returning: b "]);
    close(all.combined().budgets.get(all.b)!.returned, due, 0.01);
    close(all.spent(all.b) - spent, 30, 0.01);
    assert.equal(all.stand().returningOf(all.b), 0);
  });

  test("nobody lends before a person has set a limit, and capacity is written down all the same", () => {
    const all = world({ a: 10, b: 20 }, { lends: true });
    all.limitedSince = null;
    all.use({ a: 180 });
    assert.deepEqual(all.store.books.countedIntervals(0).map(({ capacity, lent }) => [capacity, lent]), [[1000, {}]]);
  });

  test("what waits and what an epic still takes of its bet stay with their budget", () => {
    const all = world({ a: 40, b: 20 }, { lends: true });
    all.budgeting.change((edit) => edit.update(all.a, { estimateUsd: 250 }));
    all.use({ a: 50 });
    const waiting = [1, 2, 2].map((id) => ({ id: `start-${id}`, budget: all.b, slice: null, type: null, model: null }));
    const { budgets } = all.combined({ waiting });
    assert.deepEqual([budgets.get(all.a)!.heldBack, budgets.get(all.b)!.waiting], [200, 10], "each start once, at half a percent of capacity");
    all.budgeting.change((edit) => edit.update(all.a, { estimateUsd: 30 }));
    assert.equal(all.combined().budgets.get(all.a)!.heldBack, 0);
  });
});

suite("what runs take", () => {
  test("is the middle of what finished threads of the same type and model did, once there are five", () => {
    const all = world();
    const { budgeting } = all;
    budgeting.change(() => all.store.books.addWorkType("wt_1", "review", "", MONDAY));
    for (const [index, usd] of [2, 4, 6, 8, 10].entries()) {
      budgeting.thread(`r${index}`);
      budgeting.say(`r${index}`, "work-type", "review");
      if (index === 4) {
        all.pass(DAY + INTERVAL);
        assert.equal(all.combined().expected.size, 0);
      }
      all.use({ [`r${index}`]: usd }, { model: "opus" });
    }
    all.pass(DAY + INTERVAL);
    assert.deepEqual([...all.combined().expected], [[JSON.stringify(["review", "opus"]), 6]]);
  });

  test("a claim gets smaller by what its run was measured to use since", () => {
    const all = world();
    all.use({ a: 5 });
    const own = claim(all.a, 20, { thread: "a", at: MONDAY + 1 });
    all.use({ a: 8 });
    assert.deepEqual([all.stand({ claims: [own] }).liveOf(all.a), all.stand({ claims: [own] }).spentOf(all.a)], [12, 25]);
  });
});

suite("the report", () => {
  test("has the capacity that was counted, and who lent", () => {
    const all = world({ a: 10, b: 20 }, { lends: true });
    all.use({ a: 180 });
    all.week().rate = 20;
    all.use({ a: 1 });
    const combining = all.fresh();
    all.count(combining);
    assert.equal(combining.capacities.capacity(MONDAY, all.now), 1500);
    const { ongoing, weeks } = new Reporting(all.store, combining.capacities).report({ from: MONDAY - 9 * HOUR, to: MONDAY - 9 * HOUR + WEEK, now: all.now });
    assert.ok(ongoing.find(({ budget }) => budget.id === UNASSIGNED_BUDGET)!["lent-usd"] > 0);
    assert.equal(weeks[0]!["capacity-usd"], 1500);
  });
});
