import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { CLAUDE, limit, poolOf, standing } from "../../tests/standing.ts";
import { MONDAY } from "../../tests/told.ts";
import { UNDIVIDED } from "../budgets/division.ts";
import type { Corrections } from "../pools/limits.ts";
import type { Measured } from "../pools/pools.ts";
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
