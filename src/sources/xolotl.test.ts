import assert from "node:assert/strict";
import { test } from "node:test";

import { XolotlStandIn } from "../../tests/stand-ins/xolotl.ts";
import type { Hold } from "../turns/types.ts";
import { sessionDigest } from "./sessions.ts";
import { Xolotl } from "./xolotl.ts";

test("a conversation is held under whichever of its workspace's keys it has, and a turn that has begun under one of them goes on", async () => {
  const gateway = await XolotlStandIn.start(() => 0);
  for (const name of ["a", "b"]) gateway.keys.set(`xol_${name}`, `agents/${name}`);
  const xolotl = new Xolotl(gateway.url, async () => gateway.key);
  const ask = (key: string, takes = 0): Promise<Response> => fetch(`${gateway.url}/claude/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-claude-code-session-id": "c", "x-takes": String(takes) } });
  const hold = (id: string, quietSince: number): Hold => ({ id, workspace: "box", thread: "one", agent: "claude-code", session: sessionDigest("claude-code", "c"), clients: ["agents/a", "agents/b"], model: null, reason: "Checkout has used its 40% of Claude's week", reopensAt: 4_000_000_000, quietSince, waitsUntil: null, askedAt: 0, isUp: false });
  try {
    const turn = ask("xol_b", 200);
    while (gateway.holds.asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual([...(await xolotl.hold([hold("1", Date.now())], 0)).settled], [["1", "busy"]]);
    assert.equal((await turn).status, 200);
    assert.deepEqual([...(await xolotl.hold([hold("2", Date.now() + 1000)], 0)).settled], [["2", "held"]]);
    const refused = await ask("xol_b");
    assert.equal(refused.status, 429);
    assert.match(await refused.text(), /Checkout has used its 40% of Claude's week \(reset after \d+h/u);
    const { refusals } = await xolotl.hold([], 0);
    assert.deepEqual(refusals.map(({ id, session }) => [id, session]), [[1, sessionDigest("claude-code", "c")]]);
    assert.deepEqual((await xolotl.hold([], 1)).refusals, []);
    assert.equal((await ask("xol_b")).status, 200);
  } finally {
    await gateway.stop();
  }
});
