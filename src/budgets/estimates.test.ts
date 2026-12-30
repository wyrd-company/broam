import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { close } from "../../tests/running.ts";
import { CLAUDE, divided, limit } from "../../tests/standing.ts";
import { countsOf, estimateFrom, leftOn, problemWith, workOn, type Estimate } from "./estimates.ts";

const FABLE = limit("claude", "7d-fable");
const [GEMINI, OTHERS] = [limit("antigravity", "gemini-weekly"), limit("antigravity", "3p-weekly")];
const LIMITS = [CLAUDE, FABLE, limit("claude", "5h", 5 * 3600), GEMINI, OTHERS];
const estimate = (...work: Parameters<typeof estimateFrom>[0]["work"]): Estimate => ({ of: "shop/one", ...estimateFrom({ work }) });

suite("what an epic takes", () => {
  test("lines that come to the same are added up before anything is left, and one that took more leaves nothing", () => {
    const one = estimate(
      { provider: "claude", "work-type": "building", usd: 100, "finished-usd": 90 },
      { provider: "claude", model: "claude-opus-5-6", "work-type": "building", usd: 50, "finished-usd": 80 },
      { provider: "claude", "work-type": "review", usd: 40 },
      { provider: "codex", "work-type": "building", usd: 999 },
    );
    assert.deepEqual(workOn(one, CLAUDE, LIMITS, []), { all: 190, left: 40 });
    assert.equal(workOn(one, FABLE, LIMITS, []), null, "it has nothing for that pool");
  });

  test("a line counts on each pool that its model draws on, and one of another family is a line of its own", () => {
    const one = estimate(
      { provider: "claude", model: "claude-fable-5-2", "work-type": "building", usd: 100, "finished-usd": 120 },
      { provider: "claude", "work-type": "building", usd: 50 },
      { provider: "antigravity", model: "gemini-3.8-pro", "work-type": "review", usd: 30 },
      { provider: "antigravity", model: "claude-opus-5-6-thinking", "work-type": "review", usd: 20 },
    );
    assert.deepEqual([CLAUDE, FABLE, GEMINI, OTHERS].map((on) => workOn(one, on, LIMITS, [])), [{ all: 150, left: 50 }, { all: 100, left: 0 }, { all: 30, left: 30 }, { all: 20, left: 20 }]);
  });

  test("only a budget has something left of its epic's", () => {
    const one = estimate({ provider: "claude", "work-type": "building", usd: 100 });
    assert.deepEqual([...leftOn([one], CLAUDE, LIMITS, [], divided({ shop: 40 }))], []);
    assert.deepEqual([...leftOn([one], CLAUDE, LIMITS, [], divided({ shop: 40, "shop/one": 20 }))], [["shop/one", 100]]);
  });

  test("a line that belongs to no weekly pool is refused", () => {
    const codeOf = (provider: "claude" | "codex" | "antigravity", model?: string, limits = LIMITS, corrections = [] as Parameters<typeof problemWith>[2]): string | undefined => problemWith(estimate({ provider, "work-type": "building", usd: 1, ...(model === undefined ? {} : { model }) }), limits, corrections)?.code;
    assert.deepEqual([codeOf("claude"), codeOf("antigravity"), codeOf("antigravity", "gemini-3.8-pro"), codeOf("codex"), codeOf("codex", "gpt-6.2-sol")], [undefined, "model-needed", undefined, "model-without-pool", "model-without-pool"]);
    assert.equal(codeOf("claude", "glm-5.2-air", LIMITS, [{ provider: "claude", window: "7d", models: ["claude-*"] }]), "model-without-pool");
  });

  test("counts in full when the week begins, and falls to twice its budget's pace until the reset", () => {
    const one = { takes: 60, byPace: 4, shareLeft: 28 };
    assert.deepEqual([1, 0.5, 0].map((weekLeft) => countsOf({ ...one, weekLeft })), [28, 18, 8]);
    // One that its pace gets to counts as it is, whenever that is asked.
    for (const weekLeft of [1, 0.5, 0.01, 0]) close(countsOf({ takes: 7, byPace: 4, shareLeft: 28, weekLeft }), 7);
    assert.equal(countsOf({ takes: 60, byPace: 4, shareLeft: -3, weekLeft: 1 }), 8, "beyond its share only what its pace says");
    assert.equal(countsOf({ takes: 60, byPace: 0, shareLeft: 28, weekLeft: 1 / 168 }), 28 / 168, "nearly nothing is kept in the last hour for one that never began");
  });
});
