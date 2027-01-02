import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { asked, at, CLAUDE, divided, done, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { UNASSIGNED, withShare } from "../budgets/division.ts";
import type { Budgets } from "../budgets/budgets.ts";
import type { ShareTarget } from "../interface/v0-2/http-api.generated.ts";
import { History, sourceKey, type Labels } from "../labels/labels.ts";
import { DAY, HOUR, type Seconds } from "../pools/types.ts";
import { Store, type StoredOverride } from "../store/store.ts";
import { blockersOf } from "./blockers.ts";
import { decide, gateOf, otherProvider, roomOn, type Asked, type NarrowedHolder } from "./decisions.ts";
import { asTimePasses, Standings, type Standing, type StoredNarrowed } from "./standing.ts";

const FABLE = limit("claude", "7d-fable");
const HOURS = limit("claude", "5h", 5 * HOUR);
const CODEX = limit("codex", "7d");
const OTHERS = limit("antigravity", "3p-weekly");

/** Everybody keeps their share, so nothing is borrowed. What is lent has tests of its own. */
const keeping = (...given: Parameters<typeof divided>): ReturnType<typeof divided> => {
  const division = divided(...given);
  return { ...division, keeps: new Set([...division.budgets.keys(), UNASSIGNED]) };
};
const says = (stands: Standing, work: Asked): unknown => decide(stands, work, []).reasons.map(({ kind, text }) => [kind, text]);

suite("what blocks a start or a turn", () => {
  const week = keeping({ storefront: 50, "storefront/checkout": 40, billing: 15 }, { review: 20 });

  test("nothing blocks anything until a person has set a limit, nor in a workspace that is only measured", () => {
    const full = [poolOf(CLAUDE, { by: { "storefront/checkout": 100 } })];
    assert.deepEqual(says(standing(week, full, { limitedSince: null }), asked("storefront/checkout")), []);
    assert.deepEqual(says(standing(week, full), asked("storefront/checkout", { isHeld: false })), []);
    assert.equal(decide(standing(week, full), asked("storefront/checkout"), []).reasons.length, 3);
  });

  test("a budget blocks its own work once it has used its share, and nobody else's", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "storefront/checkout": 40, billing: 14.9 } })]);
    assert.deepEqual(says(stands, asked("storefront/checkout")), [["budget", "Checkout has used its 40% of Claude's week"]]);
    assert.deepEqual(says(stands, asked("billing")), []);
    assert.deepEqual(says(stands, asked("storefront")), []);
    assert.deepEqual(says(stands, asked(null)), []);
    assert.deepEqual(decide(stands, asked("storefront/checkout"), []).reopens, { at: at(3 * DAY), about: false });
  });

  test("an epic without a budget fills its product's slice, and the epics with one go on", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "storefront/search": 10, "storefront/checkout": 20 } })]);
    assert.deepEqual(says(stands, asked("storefront/search")), [["budget", "Storefront has used its 10% of Claude's week beside its epics"]]);
    assert.deepEqual(says(stands, asked("storefront")), [["budget", "Storefront has used its 10% of Claude's week beside its epics"]]);
    assert.deepEqual(says(stands, asked("storefront/checkout")), []);
  });

  test("work without an owner, and of an owner without a budget, meets Unassigned, also when that has nothing left", () => {
    const stands = standing(keeping({ storefront: 90 }), [poolOf(CLAUDE, { by: { storefront: 1 } })]);
    for (const owner of [null, "docs", "docs/site", UNASSIGNED]) assert.deepEqual(says(stands, asked(owner)), [["budget", "Work without a budget has no share of Claude's week"]]);
  });

  test("the first turn of a start is decided by its type of work and its owner before its thread is labelled", () => {
    const division = { ...keeping({ reviews: 5, storefront: 50 }), types: new Map([["review", "reviews"]]) };
    const stands = standing(division, [poolOf(CLAUDE, { by: { storefront: 1 } })]);
    const covers = new Map([[sourceKey({ kind: "work-type", "work-type": "review" }), "reviews"], [sourceKey({ kind: "workspace", workspace: "box" }), "storefront"]]);
    const budgetOf = (label?: { readonly owner?: string; readonly workType: string }): unknown =>
      blockersOf({ standing: stands, covers, now: MONDAY, held: new Set(["box"]), place: () => undefined, said: () => undefined, corrections: [] }, { workspace: "box", thread: "new", provider: "claude", model: "claude-opus-5-6", ...(label === undefined ? {} : { start: { label } }) }).budget;
    assert.deepEqual([budgetOf(), budgetOf({ workType: "building" }), budgetOf({ workType: "review" }), budgetOf({ owner: "billing", workType: "review" }), budgetOf({ owner: UNASSIGNED, workType: "review" })], ["storefront", "storefront", "reviews", "reviews", UNASSIGNED]);
  });

  test("an old limit adds up every budget, and blocks only its own work type", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "storefront/checkout:review": 11, "billing:review": 4, "none:review": 5 } })]);
    assert.deepEqual(says(stands, asked("billing", { "work-type": "review" })), [["type-cap", "Review has used its 20% of Claude's week"]]);
    assert.deepEqual(says(stands, asked("billing", { "work-type": "building" })), []);
    assert.deepEqual(says(stands, asked("billing")), []);
  });

  test("the reserve is kept from everybody, and nothing passes the provider's own limit", () => {
    const outside = (used: number): Standing => standing(week, [poolOf(CLAUDE, { by: { billing: 1 }, used })]);
    assert.deepEqual(says(outside(89.9), asked("billing")), []);
    assert.deepEqual(says(outside(90), asked("billing")), [["reserve", "Claude is down to its reserve, 10%"]]);
    assert.deepEqual(says(outside(97), asked("billing")), [["reserve", "Claude is down to its reserve, 10%"]]);
    assert.deepEqual(says(outside(100), asked("billing")), [["provider-limit", "Claude's own limit is reached"], ["reserve", "Claude's reserve of 10% is used up"]]);
    const without = done(withShare(week, { kind: "reserve" }, null, 0));
    assert.deepEqual(says(standing(without, [poolOf(CLAUDE, { used: 99 })]), asked("billing")), []);
  });

  test("a short pool blocks from 95% on, so that turns in progress can end", () => {
    const short = (used: number): Standing => standing(week, [poolOf(HOURS, { used, resetsIn: HOUR }), poolOf(CLAUDE, { by: { billing: 1 } })]);
    assert.deepEqual(says(short(94), asked("billing")), []);
    assert.deepEqual(says(short(95), asked("billing")), [["short-pool", "Claude's 5-hour limit is nearly full, at 95%"]]);
    assert.deepEqual(says(short(100), asked("billing")), [["provider-limit", "Claude's own 5-hour limit is reached"], ["short-pool", "Claude's 5-hour limit is full"]]);
    assert.deepEqual(decide(short(95), asked("billing"), []).reopens, { at: at(HOUR), about: false });
  });

  test("every reason on every pool is listed, and the last of them to clear says when", () => {
    const stands = standing(week, [poolOf(HOURS, { used: 96, resetsIn: HOUR }), poolOf(CLAUDE, { by: { "billing:review": 20 }, used: 91, resetsIn: DAY }), poolOf(FABLE, { by: { billing: 15 }, resetsIn: 5 * DAY }), poolOf(CODEX, { by: { billing: 15 }, resetsIn: 6 * DAY })]);
    const { reasons, reopens } = decide(stands, asked("billing", { "work-type": "review", model: "claude-fable-5-2" }), []);
    assert.deepEqual(reasons.map(({ kind, pool }) => [kind, pool]), [["short-pool", "claude/5h"], ["reserve", "claude/7d"], ["budget", "claude/7d"], ["type-cap", "claude/7d"], ["budget", "claude/7d-fable"]]);
    assert.deepEqual(reopens, { at: at(5 * DAY), about: false });
    // Another model draws on fewer pools, and another provider on its own.
    assert.deepEqual(decide(stands, asked("billing"), []).reopens, { at: at(DAY), about: false });
    assert.deepEqual(says(stands, asked("billing", { provider: "codex", model: "gpt-6.2-sol" })), [["budget", "Billing has used its 15% of Codex's week"]]);
  });

  test("a pool that has not begun, that was never read, or that is neither a week nor short blocks nothing", () => {
    const month = limit("claude", "30d", 30 * DAY);
    const stands = standing(keeping({ storefront: 90 }), [poolOf(CLAUDE, { used: 0, hasBegun: false }), poolOf(FABLE, { used: null, hasBegun: false }), poolOf(month, { used: 100 })]);
    assert.deepEqual(says(stands, asked(null, { model: "claude-fable-5-2" })), []);
    assert.equal(gateOf(stands, UNASSIGNED, "claude/7d").state, "open");
  });

  test("a model that draws on no pool is never blocked", () => {
    assert.deepEqual(says(standing(week, [poolOf(FABLE, { by: { billing: 15 } })]), asked("billing", { model: "claude-haiku-5-5" })), []);
  });

  test("the room of an admitted start is set aside for it, so its budget does not block its run, and everything else does", () => {
    const stands = standing(week, [poolOf(CLAUDE, { by: { "billing:review": 20 } })]);
    const run = asked("billing", { "work-type": "review", isReserved: true });
    assert.deepEqual(decide(stands, run, []).reasons.map(({ kind }) => kind), ["type-cap"]);
  });

  test("a gate is what blocks a budget on one pool, without type caps and short pools", () => {
    const stands = standing(week, [poolOf(HOURS, { used: 99, resetsIn: HOUR }), poolOf(CLAUDE, { by: { "billing:review": 20 } }), poolOf(CODEX, { by: { billing: 3 } })]);
    assert.deepEqual(gateOf(stands, "billing", "claude/7d"), { budget: "billing", pool: "claude/7d", state: "closed", reasons: [{ kind: "budget", text: "Billing has used its 15% of Claude's week", pool: "claude/7d" }], reopens: { at: at(3 * DAY), about: false } });
    assert.deepEqual(gateOf(stands, "billing", "codex/7d"), { budget: "billing", pool: "codex/7d", state: "open", reasons: [], reopens: null });
    assert.equal(gateOf(stands, "storefront", "claude/7d").state, "open");
  });

  test("a budget with another share on one pool is judged by that share there", () => {
    const only = done(withShare(week, { kind: "budget", budget: "billing" } satisfies ShareTarget, "codex/7d", 5));
    const stands = standing(only, [poolOf(CLAUDE, { by: { billing: 6 } }), poolOf(CODEX, { by: { billing: 6 } })]);
    assert.deepEqual([gateOf(stands, "billing", "claude/7d").state, gateOf(stands, "billing", "codex/7d").state], ["open", "closed"]);
  });

  test("a limit for one family of models is named with the models", () => {
    const stands = standing(week, [poolOf(OTHERS, { by: { billing: 15 }, used: 90 })]);
    assert.deepEqual(says(stands, asked("billing", { provider: "antigravity", model: "gpt-6.2-sol" })), [["reserve", "The week for Antigravity's Claude and GPT models is down to its reserve, 10%"], ["budget", "Billing has used its 15% of the week for Antigravity's Claude and GPT models"]]);
  });

  test("an override passes short-pool, reserve, budget and type-cap, never provider-limit, takes no loan, covers descendants and ends at reset", () => {
    const grant = (thread: string, windows: readonly string[] = ["7d"], rest: Partial<StoredOverride> = {}): StoredOverride => ({
      number: 1, id: "override-1", changeId: "press-1", workspace: "box", thread, provider: "claude", model: "claude-opus-5-6",
      amount: 3, at: MONDAY - HOUR, by: { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" }, withdrawnAt: null, withdrawnNumber: null,
      pools: windows.map((window) => ({ provider: "claude", account: "claude-1", window, periodStart: MONDAY - 4 * DAY, until: MONDAY + 3 * DAY, settledUsed: null })),
      ...rest,
    });
    const blocked = [poolOf(HOURS, { used: 96, resetsIn: HOUR }), poolOf(CLAUDE, { by: { "billing:review": 20 }, used: 91, resetsIn: DAY }), poolOf(FABLE, { by: { billing: 15 }, resetsIn: 2 * DAY })];
    const withOne = standing(week, blocked, { overrides: [grant("t1")] });
    const turn = asked("billing", { "work-type": "review", thread: { workspace: "box", thread: "t1" } });
    // Passes short-pool, reserve, budget and type-cap on claude/7d, and takes no loan claim.
    const admitted = decide(withOne, turn, []);
    assert.deepEqual([admitted.reasons, admitted.loans, admitted.overrides.map(({ id }) => id)], [[], {}, ["override-1"]]);
    // Descendants are covered, another server's thread with the same ID is not.
    assert.deepEqual(decide(withOne, { ...turn, thread: { workspace: "box", thread: "child" }, ancestors: ["child", "t1"] }, []).reasons, []);
    assert.equal(decide(withOne, { ...turn, thread: { workspace: "other", thread: "t1" } }, []).reasons.length, 4);
    // A model that draws on a second weekly pool not covered by the override is still blocked on that pool.
    assert.deepEqual(decide(withOne, { ...turn, model: "claude-fable-5-2" }, []).reasons.map(({ kind, pool }) => [kind, pool]), [["budget", "claude/7d-fable"]]);
    // No override passes the provider's own limit (on weekly or short pool).
    const fullWeekly = standing(week, [poolOf(CLAUDE, { by: { billing: 20 }, used: 100 })], { overrides: [grant("t1")] });
    assert.deepEqual(decide(fullWeekly, turn, []).reasons.map(({ kind }) => kind), ["provider-limit"]);
    const fullShort = standing(week, [poolOf(HOURS, { used: 100, resetsIn: HOUR }), poolOf(CLAUDE, { by: { billing: 20 }, used: 50 })], { overrides: [grant("t1")] });
    assert.deepEqual(decide(fullShort, turn, []).reasons.map(({ kind }) => kind), ["provider-limit"]);
    // Once the pool's advertised reset passes, the override ends as well.
    const { measured: _, workOf: __, ...copy } = withOne;
    const afterReset = asTimePasses(copy, MONDAY + DAY);
    assert.equal(afterReset.overrides.length, 0);
    // An override that is used up raises the reserve threshold by what it drew (90 -> 93), and blocks as usual.
    const usedUp = standing(week, [poolOf(CLAUDE, { by: { billing: 20 }, used: 91, lent: { overrideUsed: new Map([["override-1", 3]]) } })], { overrides: [grant("t1")] });
    assert.deepEqual(decide(usedUp, turn, []).reasons.map(({ kind }) => kind), ["budget"]);
    const downAgain = standing(week, [poolOf(CLAUDE, { by: { billing: 20 }, used: 93, lent: { overrideUsed: new Map([["override-1", 3]]) } })], { overrides: [grant("t1")] });
    assert.deepEqual(decide(downAgain, turn, []).reasons.map(({ kind }) => kind), ["reserve", "budget"]);
    const withdrawn = standing(week, blocked, { overrides: [grant("t1", ["7d"], { withdrawnAt: MONDAY })] });
    assert.equal(decide(withdrawn, turn, []).reasons.length, 4);
    // A multi-pool override covers both weekly pools; exhausting one leaves the other open.
    const both = standing(week, [poolOf(CLAUDE, { by: { billing: 20 }, lent: { overrideUsed: new Map([["override-1", 3]]) } }), poolOf(FABLE, { by: { billing: 15 } })], { overrides: [grant("t1", ["7d", "7d-fable"])] });
    assert.deepEqual(decide(both, { ...turn, model: "claude-fable-5-2" }, []).reasons.map(({ kind, pool }) => [kind, pool]), [["budget", "claude/7d"]]);
  });
});

suite("where everything stands", () => {
  test("once a reset has come, nothing of that pool blocks, and the others do as before", () => {
    const stands = standing(keeping({ billing: 15 }, { review: 5 }), [poolOf(HOURS, { used: 99, resetsIn: HOUR }), poolOf(CLAUDE, { by: { "billing:review": 20 }, used: 95, resetsIn: DAY }), poolOf(FABLE, { by: { billing: 15 }, resetsIn: 2 * DAY })]);
    const work = asked("billing", { "work-type": "review", model: "claude-fable-5-2" });
    const at = (seconds: Seconds): unknown => {
      // As a copy without what it was worked out from.
      const { measured: _, workOf: __, ...copy } = stands;
      const { reasons, reopens } = decide({ ...stands, ...asTimePasses(copy, MONDAY + seconds) }, work, []);
      return [reasons.map(({ kind, pool }) => `${kind} ${pool}`), reopens === null ? null : Date.parse(reopens.at) / 1000 - MONDAY];
    };
    assert.deepEqual(at(HOUR - 1), [["short-pool claude/5h", "reserve claude/7d", "budget claude/7d", "type-cap claude/7d", "budget claude/7d-fable"], 2 * DAY]);
    assert.deepEqual(at(HOUR), [["reserve claude/7d", "budget claude/7d", "type-cap claude/7d", "budget claude/7d-fable"], 2 * DAY]);
    assert.deepEqual(at(DAY), [["budget claude/7d-fable"], 2 * DAY]);
    assert.deepEqual(at(2 * DAY), [[], null]);
    assert.equal(asTimePasses(stands, MONDAY + DAY).measured.pools[1]!.state!.present, null);
  });

  test("a budget's forecast ends at its share, and everything's at the reserve", () => {
    const by = { storefront: 40, billing: 10, none: 10 };
    // Four of seven days have passed, so at their own pace they would come to 70, 17.5 and 17.5.
    const { forecast } = standing(keeping({ storefront: 50, billing: 20 }), [poolOf(CLAUDE, { by })]).pools.get("claude/7d")!;
    assert.deepEqual([...forecast!.budgets].map(([id, { heading, forecast: lands }]) => [id, Math.round(heading * 10) / 10, Math.round(lands * 10) / 10]), [["storefront", 70, 50], ["billing", 17.5, 17.5], [UNASSIGNED, 17.5, 17.5]]);
    const free = standing(keeping({ storefront: 50, billing: 20 }), [poolOf(CLAUDE, { by })], { limitedSince: null }).pools.get("claude/7d")!;
    assert.equal(Math.round(free.forecast!.pool.forecast), 105);
    const down = standing(keeping({ storefront: 50, billing: 20 }), [poolOf(CLAUDE, { by, used: 90 })]).pools.get("claude/7d")!;
    assert.deepEqual([...down.forecast!.budgets.values()].map((course) => course.forecast), [40, 10, 10]);
  });
});

suite("another provider with room", () => {
  const GEMINI = limit("antigravity", "gemini-weekly");
  const week = keeping({ storefront: 50, billing: 20 }, { review: 20 });

  test("picks the other provider furthest behind its line where at least 1% is left, skipping the current one", () => {
    const stands = standing(week, [
      poolOf(CLAUDE, { by: { billing: 20 } }),
      poolOf(CODEX, { by: { billing: 10 } }),
      poolOf(GEMINI, { by: { billing: 2 } }),
    ]);
    const candidates = [
      { provider: "claude" as const, model: "claude-opus-5-6" },
      { provider: "codex" as const, model: "gpt-6.2-sol" },
      { provider: "antigravity" as const, model: "gemini-3.8-flash" },
    ];
    const picked = otherProvider(stands, { owner: "billing", "work-type": null }, "claude", candidates, []);
    assert.equal(picked?.provider, "antigravity");
    assert.equal(picked?.pool.id, "antigravity/gemini-weekly");
    assert.equal(Math.round(picked!.left * 10) / 10, 18);
  });

  test("requires at least 1% when offering, takes nothing from the reserve (neither returning lender nor override), and uses openNow when borrowing", () => {
    // Codex has only 0.8% left: refused when offering (minLeft = 1), allowed for auto-move (minLeft = NEARLY).
    const small = standing(week, [poolOf(CLAUDE, { by: { billing: 20 } }), poolOf(CODEX, { by: { billing: 19.2 } })]);
    assert.equal(otherProvider(small, { owner: "billing", "work-type": null }, "claude", [{ provider: "codex", model: "gpt-6.2-sol" }], [], 1), null);
    assert.equal(otherProvider(small, { owner: "billing", "work-type": null }, "claude", [{ provider: "codex", model: "gpt-6.2-sol" }], [], 1e-9)?.provider, "codex");

    // Pool down to reserve: even a returning lender (back > 0) is rejected because moving takes nothing from the reserve.
    const returning = standing(week, [
      poolOf(CLAUDE, { by: { billing: 20 } }),
      poolOf(CODEX, { by: { billing: 10, storefront: 55 }, used: 90, lent: { parts: new Map([["billing", 5]]) } }),
    ]);
    assert.equal(decide(returning, asked("billing", { provider: "codex", model: "gpt-6.2-sol" }), []).reasons.length, 0, "returning lender can run directly");
    assert.equal(roomOn(returning, { owner: "billing", "work-type": null, provider: "codex", model: "gpt-6.2-sol" }, []), null, "but moving takes nothing from reserve");

    // An active override on the candidate provider does not count as room there.
    const override: StoredOverride = {
      number: 1, id: "override-1", changeId: "p1", workspace: "box", thread: "t1", provider: "codex", model: "gpt-6.2-sol",
      amount: 5, at: MONDAY - HOUR, by: { issuer: "i", subject: "s", name: "Ana" }, withdrawnAt: null, withdrawnNumber: null,
      pools: [{ provider: "codex", account: "codex-1", window: "7d", periodStart: MONDAY - 4 * DAY, until: MONDAY + 3 * DAY, settledUsed: null }],
    };
    const overridden = standing(week, [poolOf(CLAUDE, { by: { billing: 20 } }), poolOf(CODEX, { by: { billing: 20 } })], { overrides: [override] });
    assert.equal(roomOn(overridden, { owner: "billing", "work-type": null, provider: "codex", model: "gpt-6.2-sol", thread: { workspace: "box", thread: "t1" } }, []), null);

    // Where a budget can borrow, roomOn reports openNow and preserves the loan claim.
    const lendingWeek = divided({ storefront: 50, billing: 20 });
    const borrowing = standing(lendingWeek, [
      poolOf(CLAUDE, { by: { billing: 20 } }),
      poolOf(CODEX, { by: { billing: 20, storefront: 2 } }),
    ], { borrowers: { "codex/7d": { budget: "billing", since: MONDAY, usedAt: null, passed: [] } } });
    const borrowed = roomOn(borrowing, { owner: "billing", "work-type": null, provider: "codex", model: "gpt-6.2-sol" }, [], 1);
    assert.ok(borrowed !== null && borrowed.left >= 1);
    assert.ok("codex/7d" in borrowed.decision.loans);
  });

  test("when a model draws on several weekly pools, reports the one with least left and takes the first unblocked model per provider", () => {
    const stands = standing(week, [
      poolOf(CLAUDE, { by: { billing: 5 } }),
      poolOf(FABLE, { by: { billing: 18 } }),
      poolOf(CODEX, { by: { billing: 20 } }),
    ]);
    const fableRoom = roomOn(stands, { owner: "billing", "work-type": null, provider: "claude", model: "claude-fable-5-2" }, [], 1);
    assert.equal(fableRoom?.pool.id, "claude/7d-fable");
    assert.equal(Math.round(fableRoom!.left * 10) / 10, 2);

    // If the first model on Claude (fable) is blocked on 7d-fable, the second model (opus) on Claude is chosen.
    const fableBlocked = standing(week, [
      poolOf(CLAUDE, { by: { billing: 5 } }),
      poolOf(FABLE, { by: { billing: 20 } }),
      poolOf(CODEX, { by: { billing: 20 } }),
    ]);
    const picked = otherProvider(fableBlocked, { owner: "billing", "work-type": null }, "codex", [
      { provider: "claude", model: "claude-fable-5-2" },
      { provider: "claude", model: "claude-opus-5-6" },
    ], [], 1);
    assert.equal(picked?.model, "claude-opus-5-6");
    assert.equal(picked?.pool.id, "claude/7d");
  });
});

suite("narrowed gates", () => {
  const POOL = "claude/7d";
  const week = keeping({ a: 40, b: 30 }); // unassigned = 20, reserve = 10 -> ceiling = 90
  const halfWeek = (by: Record<string, number>, outside: number, extra: { readonly narrowed?: Readonly<Record<string, StoredNarrowed>>; readonly limitedSince?: Seconds | null; readonly narrowedHolders?: readonly NarrowedHolder[]; readonly overrides?: readonly StoredOverride[]; readonly workPerPercent?: number | null } = {}) => {
    const sum = Object.values(by).reduce((total, value) => total + value, 0);
    const pool = poolOf(CLAUDE, { by, used: sum + outside, resetsIn: 3.5 * DAY });
    const adjusted = extra.workPerPercent === undefined ? pool : { ...pool, state: { ...pool.state!, present: { ...pool.state!.present!, workPerPercent: extra.workPerPercent } } };
    return standing(week, [adjusted], {
      ...(extra.narrowed === undefined ? {} : { narrowed: extra.narrowed }),
      ...(extra.limitedSince === undefined ? {} : { limitedSince: extra.limitedSince }),
      ...(extra.narrowedHolders === undefined ? {} : { narrowedHolders: extra.narrowedHolders }),
      ...(extra.overrides === undefined ? {} : { overrides: extra.overrides }),
    });
  };

  test("narrows budget by budget from furthest ahead of its line when forecast without loans passes reserve by more than 2 points, and lands at reserve", () => {
    // Halfway through week (passed = 0.5):
    // a: share 40, line 20, ordinary 30 (+10 ahead), heading 60 -> alone forecast 40, growth 10
    // b: share 30, line 15, ordinary 18 (+3 ahead), heading 36 -> alone forecast 30, growth 12
    // unassigned: share 20, line 10, ordinary 5 (-5 behind), heading 10 -> alone forecast 10, growth 5
    const by = { a: 30, b: 18, none: 5 };
    // outside = 5.5 -> heading 11 -> alone = 40 + 30 + 10 + 11 = 91 (<= 92): stays open
    const inBand = halfWeek(by, 5.5);
    assert.deepEqual([gateOf(inBand, "a", POOL).state, gateOf(inBand, "b", POOL).state, gateOf(inBand, UNASSIGNED, POOL).state], ["open", "open", "open"]);

    // outside = 7.5 -> heading 15 -> alone = 95 (> 92): narrows a (95 - 10 = 85 <= 90), leaving b and unassigned open
    const one = halfWeek(by, 7.5);
    const gateA = gateOf(one, "a", POOL);
    assert.equal(gateA.state, "narrowed");
    assert.equal(gateA.reopens, null);
    assert.equal(gateA.reasons.length, 1);
    assert.equal(gateA.reasons[0]!.kind, "narrowed");
    assert.equal(gateA.reasons[0]!.text.endsWith("."), false);
    assert.deepEqual([gateOf(one, "b", POOL).state, gateOf(one, UNASSIGNED, POOL).state], ["open", "open"]);

    // outside = 12.5 -> heading 25 -> alone = 105 (> 92): narrows a (95 > 90) and b (83 <= 90), leaving unassigned open
    const two = halfWeek(by, 12.5);
    assert.deepEqual([gateOf(two, "a", POOL).state, gateOf(two, "b", POOL).state, gateOf(two, UNASSIGNED, POOL).state], ["narrowed", "narrowed", "open"]);
  });

  test("keeps narrowed state across the two-point hysteresis band and widens once forecast is back at or below reserve", () => {
    const by = { a: 30, b: 18, none: 5 };
    const first = halfWeek(by, 7.5);
    const periodStart = first.pools.get(POOL)!.beganAt!;
    assert.equal(gateOf(first, "a", POOL).state, "narrowed");

    // Forecast drops to 91 (between 90 and 92): stays narrowed because it was already narrowed in this period.
    const band = halfWeek(by, 5.5, { narrowed: { [POOL]: { periodStart, budgets: ["a"] } } });
    assert.deepEqual([gateOf(band, "a", POOL).state, gateOf(band, "b", POOL).state], ["narrowed", "open"]);

    // Still above 92 while a slowed down slightly (b now further ahead), a's growth still covers the excess -> no ping-pong to b.
    const steady = halfWeek({ a: 21, b: 25, none: 5 }, 6.5, { narrowed: { [POOL]: { periodStart, budgets: ["a"] } } });
    assert.deepEqual([gateOf(steady, "a", POOL).state, gateOf(steady, "b", POOL).state], ["narrowed", "open"]);

    // Forecast drops to 90 (<= reserve): widens back to open.
    const atReserve = halfWeek(by, 5, { narrowed: { [POOL]: { periodStart, budgets: ["a"] } } });
    assert.deepEqual([gateOf(atReserve, "a", POOL).state, gateOf(atReserve, "b", POOL).state], ["open", "open"]);

    // A different periodStart does not carry narrowed state into a new week.
    const newPeriod = halfWeek(by, 5.5, { narrowed: { [POOL]: { periodStart: periodStart - 7 * DAY, budgets: ["a"] } } });
    assert.equal(gateOf(newPeriod, "a", POOL).state, "open");
  });

  test("excludes past and future loans from the narrowing forecast, and never narrows without a learned figure, limits, or after reset", () => {
    const lending = divided({ a: 40, b: 30 });
    // a borrowed 5% already (45 ordinary), b heads to 30, unassigned heads to 20, outside 0 -> alone=95, withoutLoans=95-5=90 <= 90.
    const borrowed = standing(lending, [poolOf(CLAUDE, { by: { a: 45, b: 18, none: 12 }, resetsIn: 3.5 * DAY })]);
    assert.deepEqual([gateOf(borrowed, "a", POOL).state, gateOf(borrowed, "b", POOL).state, gateOf(borrowed, UNASSIGNED, POOL).state], ["closed", "open", "open"]);

    // Future borrowing pushes pool forecast toward 90, never past reserve; withoutLoans stays well below reserve.
    const futureLoan = standing(lending, [poolOf(CLAUDE, { by: { a: 38, b: 5, none: 5 }, resetsIn: 3.5 * DAY })]);
    assert.equal(gateOf(futureLoan, "a", POOL).state, "open");

    // No learned figure (workPerPercent = null) or no limits set -> never narrows.
    const unlearned = halfWeek({ a: 30, b: 18, none: 5 }, 15, { workPerPercent: null });
    assert.equal(gateOf(unlearned, "a", POOL).state, "open");
    const unlimited = halfWeek({ a: 30, b: 18, none: 5 }, 15, { limitedSince: null });
    assert.equal(gateOf(unlimited, "a", POOL).state, "open");

    // After advertised reset, asTimePasses clears narrowed gates immediately.
    const narrowed = halfWeek({ a: 30, b: 18, none: 5 }, 7.5);
    assert.equal(gateOf(narrowed, "a", POOL).state, "narrowed");
    assert.equal(narrowed.pools.get(POOL)!.narrowed.has("a"), true);
    const { measured: _, workOf: __, ...copy } = narrowed;
    const afterReset = asTimePasses(copy, MONDAY + 3.5 * DAY);
    assert.equal(afterReset.pools.get(POOL)!.narrowed.size, 0, "asTimePasses clears narrowed set on reset");
    assert.equal(gateOf(afterReset, "a", POOL).state, "open");
  });

  test("enforces one automated place at a time on a narrowed budget while admitting persons, own start/run, overrides, and ready releases", () => {
    const base = halfWeek({ a: 30, b: 18, none: 5 }, 7.5);
    const beganAt = base.pools.get(POOL)!.beganAt!;
    // Free place: both start and automated turn are admitted.
    assert.deepEqual(decide(base, asked("a", { isStart: true }), []).reasons, []);
    assert.deepEqual(decide(base, asked("a", { isAutomation: true }), []).reasons, []);

    const holder: NarrowedHolder = { startId: "start-1", workspace: "box", thread: "t1", run: "r1", at: MONDAY, budget: "a", pools: [POOL] };
    const busy = { ...base, narrowedHolders: [holder] };

    // Second start and unrelated automated turn are blocked with kind "narrowed".
    const blockedStart = decide(busy, asked("a", { isStart: true }), []);
    assert.deepEqual(blockedStart.reasons.map(({ kind, pool }) => [kind, pool]), [["narrowed", POOL]]);
    assert.deepEqual([blockedStart.reopens, blockedStart.atLatest], [null, at(3.5 * DAY)], "the place is free as soon as the run that holds it ends, and nobody knows when");
    const blockedAuto = decide(busy, asked("a", { isAutomation: true, thread: { workspace: "box", thread: "t2" }, run: "r2" }), []);
    assert.deepEqual(blockedAuto.reasons.map(({ kind }) => kind), ["narrowed"]);

    // Own start/run passes.
    assert.deepEqual(decide(busy, asked("a", { isAutomation: true, startId: "start-1", thread: { workspace: "box", thread: "t1" }, run: "r1" }), []).reasons, []);
    // Person is NEVER narrowed.
    assert.deepEqual(decide(busy, asked("a", { thread: { workspace: "box", thread: "t2" } }), []).reasons, []);
    // Ready release passes.
    assert.deepEqual(decide(busy, asked("a", { isStart: true, readyPools: new Map([[POOL, "release-1"]]) }), []).reasons, []);
    // Override passes.
    const override: StoredOverride = {
      number: 1, id: "override-1", changeId: "p1", workspace: "box", thread: "t2", provider: "claude", model: "claude-opus-5-6",
      amount: 3, at: MONDAY - HOUR, by: { issuer: "i", subject: "s", name: "Ana" }, withdrawnAt: null, withdrawnNumber: null,
      pools: [{ provider: "claude", account: "claude-1", window: "7d", periodStart: beganAt, until: MONDAY + 3.5 * DAY, settledUsed: null }],
    };
    const withOverride = halfWeek({ a: 30, b: 18, none: 5 }, 7.5, { narrowedHolders: [holder], overrides: [override] });
    assert.deepEqual(decide(withOverride, asked("a", { isStart: true, thread: { workspace: "box", thread: "t2" } }), []).reasons, []);

    // Round 2 r5094504858: an in-progress run from before the weekly reset STILL holds the narrowed place once the new week narrows,
    // while unbegun starts and unbegun pending sends from the previous week expire at the reset.
    const crossResetRun = { ...base, narrowedHolders: [{ ...holder, run: "r1", at: beganAt - 10 }] };
    assert.deepEqual(
      decide(crossResetRun, asked("a", { isStart: true }), []).reasons.map(({ kind, pool }) => [kind, pool]),
      [["narrowed", POOL]],
      "in-progress run begun before weekly reset still holds narrowed place when new week narrows",
    );
    const oldUnbegunStart = { ...base, narrowedHolders: [{ ...holder, run: null, at: beganAt - 10 }] };
    assert.deepEqual(decide(oldUnbegunStart, asked("a", { isStart: true }), []).reasons, [], "unbegun start from previous week does not hold new week's narrowed place");
    const oldPendingSend = { ...base, narrowedHolders: [{ startId: null, workspace: "box", thread: "t1", run: null, messageId: "m-old", at: beganAt - 10, budget: "a", pools: [POOL] }] };
    assert.deepEqual(decide(oldPendingSend, asked("a", { isStart: true }), []).reasons, [], "unbegun pending send from previous week does not hold new week's narrowed place");
    assert.deepEqual(decide(busy, asked("b", { isStart: true }), []).reasons, []);

    // roomOn blocks automated moves to an occupied narrowed pool, while allowing person moves.
    assert.equal(roomOn(busy, { owner: "a", "work-type": null, provider: "claude", model: "claude-opus-5-6", isAutomation: true }, []), null);
    assert.notEqual(roomOn(busy, { owner: "a", "work-type": null, provider: "claude", model: "claude-opus-5-6" }, []), null);
  });

  test("says a time for several reasons only when all of them are over by then", () => {
    const base = halfWeek({ a: 30, b: 18, none: 5 }, 7.5);
    const holder: NarrowedHolder = { startId: "start-1", workspace: "box", thread: "t1", run: "r1", at: MONDAY, budget: "a", pools: [POOL] };
    // The short window resets in two hours, and the run can hold the place for longer.
    const busy = { ...base, narrowedHolders: [holder], pools: new Map([...base.pools, ...standing(week, [poolOf(HOURS, { used: 97, resetsIn: 2 * HOUR })]).pools]) };
    const both = decide(busy, asked("a", { isStart: true }), []);
    assert.deepEqual(both.reasons.map(({ kind }) => kind).toSorted(), ["narrowed", "short-pool"]);
    assert.deepEqual([both.reopens, both.atLatest], [null, at(3.5 * DAY)]);
    // Without that run, the window's reset is the time.
    assert.deepEqual(decide({ ...busy, narrowedHolders: [] }, asked("a", { isStart: true }), []).reopens, { at: at(2 * HOUR), about: false });
  });

  test("persists narrowed state in Store across Standings restarts without previewing mutating it", () => {
    const store = new Store(null);
    let outside = 7.5;
    const make = (): Standings => new Standings({
      pools: { get latest() { return { at: MONDAY, through: MONDAY, pools: [poolOf(CLAUDE, { resetsIn: 3.5 * DAY, by: { a: 30, b: 18, none: 5 }, used: 53 + outside })], models: [], accountsLeftOut: [], unread: [] }; } },
      budgets: { now: () => ({ division: week, covers: new Map() }), limitedSince: () => 0 } as unknown as Budgets,
      labels: { history: () => new History(["a", "b"].map((owner) => ({ kind: "said", workspace: "box", thread: owner, part: "owner", value: owner, at: 0 }))) } as unknown as Labels,
      store,
      whoseOf: () => ({ session }) => ({ workspace: "box", thread: session }),
      going: () => ({ held: [], claims: [] }),
      corrections: [],
      clock: () => MONDAY,
    });
    const first = make();
    first.work();
    assert.equal(store.narrowed().size, 0, "work() preview does not mutate stored narrowed state");
    first.refresh();
    assert.deepEqual(store.narrowed().get(POOL)?.budgets, ["a"]);
    // Drop into hysteresis band (withoutLoans = 91) and reload Standings: a remains narrowed.
    outside = 5.5;
    const restarted = make();
    assert.equal(gateOf(restarted.now, "a", POOL).state, "narrowed");
    restarted.refresh();
    assert.deepEqual(store.narrowed().get(POOL)?.budgets, ["a"]);
    // Drop back to reserve (withoutLoans = 90): widens and removes stored row.
    outside = 5;
    restarted.refresh();
    assert.equal(gateOf(restarted.now, "a", POOL).state, "open");
    assert.equal(store.narrowed().size, 0);
  });
});
