import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { asked, at, CLAUDE, divided, done, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { UNASSIGNED, withShare } from "../budgets/division.ts";
import type { ShareTarget } from "../interface/http-api.generated.ts";
import { DAY, HOUR, type Seconds } from "../pools/types.ts";
import type { StoredOverride } from "../store/store.ts";
import { decide, gateOf, otherProvider, roomOn, type Asked } from "./decisions.ts";
import { asTimePasses, type Standing } from "./standing.ts";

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
    for (const owner of [null, "docs", "docs/site", UNASSIGNED]) assert.deepEqual(says(stands, asked(owner)), [["budget", "Unassigned has no share of Claude's week"]]);
  });

  test("a type cap adds up every budget, and blocks only its own work type", () => {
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
    assert.deepEqual(says(stands, asked("billing", { provider: "antigravity", model: "gpt-6.2-sol" })), [["reserve", "Antigravity for other models is down to its reserve, 10%"], ["budget", "Billing has used its 15% of Antigravity's week for other models"]]);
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
