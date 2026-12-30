import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE, divided, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { Ready } from "../allowances/ready.ts";
import { UNDIVIDED } from "../budgets/division.ts";
import type { Corrections } from "../pools/limits.ts";
import type { Measured } from "../pools/pools.ts";
import { DAY } from "../pools/types.ts";
import { TurnStore } from "../store/turn-store.ts";
import { divisionView } from "./division.ts";

const FABLE = limit("claude", "7d-fable");
const MYSTERY = limit("claude", "7d-mystery");
const CODEX = limit("codex", "7d");
const GEMINI = limit("antigravity", "gemini-weekly");

const seenModel = (provider: "claude" | "codex" | "antigravity", model: string): Measured["models"][number] => ({ provider, model, requests: 1, hasPrice: true });

function hasModelsByPool(
  pools: readonly ReturnType<typeof poolOf>[],
  models: Measured["models"],
  corrections: Corrections = [],
): Record<string, boolean> {
  const base = standing(UNDIVIDED, pools);
  const withModels = { ...base, measured: { ...base.measured, models } };
  const view = divisionView({ now: MONDAY, corrections, standing: withModels, covers: new Map(), revision: 0 });
  return Object.fromEntries(view.pools.map((pool) => [pool.id, pool["has-models"]]));
}

suite("divisionView has-models", () => {
  test("is true for every pool on a new installation before any model has been used", () => {
    const pools = [poolOf(CLAUDE, { used: 25 }), poolOf(CODEX, { used: 10 })];
    assert.deepEqual(hasModelsByPool(pools, []), { "claude/7d": true, "codex/7d": true });
  });

  test("stays true for a family pool when that provider has no used models, even if another provider does", () => {
    const pools = [poolOf(CLAUDE, { used: 25 }), poolOf(FABLE, { used: 0 }), poolOf(GEMINI, { used: 0 }), poolOf(CODEX, { used: 10 })];
    assert.deepEqual(hasModelsByPool(pools, [seenModel("codex", "gpt-6.2-sol")]), {
      "claude/7d": true,
      "claude/7d-fable": true,
      "antigravity/gemini-weekly": true,
      "codex/7d": true,
    });
  });

  test("is false only when models of that provider were used and none draws on the pool, and never for an all-models pool", () => {
    const pools = [poolOf(CLAUDE, { used: 25 }), poolOf(FABLE, { used: 0 }), poolOf(MYSTERY, { used: 0 }), poolOf(CODEX, { used: 10 })];
    const used = [seenModel("claude", "claude-opus-5-6")];
    assert.deepEqual(hasModelsByPool(pools, used), {
      "claude/7d": true,
      "claude/7d-fable": false,
      "claude/7d-mystery": false,
      "codex/7d": true,
    });

    // Adding a configuration correction for the pool flips has-models back to true.
    assert.deepEqual(hasModelsByPool(pools, used, [{ provider: "claude", window: "7d-mystery", models: ["claude-opus-*"] }]), {
      "claude/7d": true,
      "claude/7d-fable": false,
      "claude/7d-mystery": true,
      "codex/7d": true,
    });

    // Once a matching family model is used, the family pool reports true too.
    assert.deepEqual(hasModelsByPool(pools, [...used, seenModel("claude", "claude-fable-5-2")]), {
      "claude/7d": true,
      "claude/7d-fable": true,
      "claude/7d-mystery": false,
      "codex/7d": true,
    });
  });
});

suite("a week of which a part of the reserve is spent", () => {
  /** Half of the week has passed, and an override paid some of the reserve of 10. Of the rest, a budget used 20 and the others came from outside, for which no budget closes. */
  const at = (ordinary: number, overrides: number) => {
    const pools = [poolOf(CLAUDE, { used: ordinary + overrides, by: { a: 20 + overrides }, paid: { a: overrides }, lent: { overrideUsed: new Map([["override-1", overrides]]) }, resetsIn: 3.5 * DAY })];
    const stands = standing(divided({ a: 90 }), pools);
    const [view] = divisionView({ now: MONDAY, corrections: [], standing: stands, covers: new Map(), revision: 0 }).pools;
    const items = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => ({ id, work: { kind: "owner", owner: id }, owner: id, providers: null, workspace: null }) as const);
    const ready = new Ready({ store: new TurnStore(null), items: () => items, working: () => [], isCurrent: () => true, isPresent: () => true, canLaunch: () => true, eventsStopped: () => null, now: () => MONDAY, standing: () => stands });
    ready.review();
    const released = ready.releases().reduce((sum, { amount }) => sum + amount, 0);
    return { unused: view!["above-reserve"]!, reaches: view!["reaches-reserve-at"], narrowed: stands.pools.get("claude/7d")!.narrowed.size, released: Math.round(released * 10) / 10 };
  };

  test("says that as much would go unused as ready work is released from", () => {
    // It comes to 85 and the 5 of the override, and ordinary work stops at 95.
    assert.deepEqual(at(42.5, 5), { unused: 5, reaches: null, narrowed: 0, released: 5 });
    assert.deepEqual(at(42.5, 0), { unused: 5, reaches: null, narrowed: 0, released: 5 }, "as without the override");
  });

  test("never says that some would go unused while the pool reaches its reserve or a gate narrows", () => {
    for (let overrides = 0; overrides <= 10; overrides += 2.5) {
      for (let ordinary = 38; ordinary <= 47; ordinary += 0.5) {
        const { unused, reaches, narrowed, released } = at(ordinary, overrides);
        const says = `${ordinary} and ${overrides} of the reserve: ${JSON.stringify({ unused, reaches, narrowed, released })}`;
        assert.equal(unused, Math.round((90 - 2 * ordinary) * 10) / 10, says);
        assert.equal(released, unused > 2 ? unused : 0, says);
        assert.equal(reaches !== null, unused < 0, says);
        assert.equal(narrowed > 0, unused < -2, says);
      }
    }
  });
});
