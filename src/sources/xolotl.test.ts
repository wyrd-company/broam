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
  const hold = (id: string, quietSince: number): Hold => ({ id, workspace: "box", thread: "one", agent: "claude-code", session: sessionDigest("claude-code", "c"), clients: ["agents/a", "agents/b"], model: null, pool: "claude/7d", reason: "Checkout has used its 40% of Claude's week", reopensAt: 4_000_000_000, quietSince, waitsUntil: null, askedAt: 0, isUp: false });
  try {
    const turn = ask("xol_b", 200);
    while (gateway.holds.asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual([...(await xolotl.hold([hold("1", Date.now())]))], [["1", "busy"]]);
    assert.equal((await turn).status, 200);
    assert.deepEqual([...(await xolotl.hold([hold("2", Date.now() + 1000)]))], [["2", "held"]]);
    const refused = await ask("xol_b");
    assert.equal(refused.status, 429);
    assert.match(await refused.text(), /Checkout has used its 40% of Claude's week \(reset after \d+h/u);
    await xolotl.hold([]);
    assert.equal((await ask("xol_b")).status, 200);
  } finally {
    await gateway.stop();
  }
});

test("probes Xolotl's clock with DELETE, sends asked_at_ms on 0.9.5, and omits it on older Xolotl", async () => {
  const gateway = await XolotlStandIn.start(() => 0);
  gateway.keys.set("xol_a", "agents/a");
  gateway.holds.behind = 20_000;
  let mono = 1_000;
  const xolotl = new Xolotl(gateway.url, async () => gateway.key, () => mono);
  try {
    const offset = await xolotl.offset();
    assert.equal(xolotl.supportsClock, true);
    assert.equal(offset !== null, true);
    assert.deepEqual(gateway.holds.deleted, ["broam-clock"]);
    assert.equal(gateway.holds.sets.length, 0, "probing never sends an empty PUT");

    const nowOnGateway = Math.floor(mono + offset!);
    const session = sessionDigest("claude-code", "s1");
    const hookHold: Hold = {
      id: "h1",
      workspace: "box",
      thread: "t1",
      agent: "claude-code",
      session,
      clients: ["agents/a"],
      model: null,
      pool: "claude/7d",
      reason: "Blocked",
      reopensAt: 4_000_000_000,
      quietSince: null,
      waitsUntil: nowOnGateway + 1500,
      hookAskedAt: nowOnGateway,
      askedAt: Date.now(),
      isUp: false,
    };
    assert.deepEqual([...(await xolotl.hold([hookHold]))], [["h1", "held"]]);
    // Release h1, let a request start at nowOnGateway + 50, then send a hook hold whose asked_at_ms is before that start: Xolotl must answer busy (proving asked_at_ms crossed the wire).
    await xolotl.hold([]);
    const req = await fetch(`${gateway.url}/claude/v1/messages`, { method: "POST", headers: { authorization: "Bearer xol_a", "x-claude-code-session-id": "s1" } });
    assert.equal(req.status, 200);
    assert.deepEqual([...(await xolotl.hold([{ ...hookHold, id: "h1b", hookAskedAt: nowOnGateway - 10, waitsUntil: nowOnGateway + 5000 }]))], [["h1b", "busy"]]);

    // A failure clears the offset so the next call re-probes with DELETE; against < 0.9.5 (no now_ms, 422 on asked_at_ms), asked_at_ms is omitted.
    gateway.isSilent = true;
    await assert.rejects(xolotl.hold([]));
    gateway.isSilent = false;
    gateway.holds.legacy = true;
    gateway.holds.behind = 0;
    assert.equal(await xolotl.offset(), null);
    assert.equal(xolotl.supportsClock, false);
    assert.equal(gateway.holds.deleted.length, 2);
    assert.deepEqual([...(await xolotl.hold([{ ...hookHold, id: "h2", waitsUntil: Date.now() + 1500 }]))], [["h2", "held"]]);
  } finally {
    await gateway.stop();
  }
});

test("retries Xolotl reads once on a lost connection, stops after two, and never repeats a PUT hold write", async () => {
  const gateway = await XolotlStandIn.start(() => 0);
  gateway.keys.set("xol_a", "agents/a");
  const xolotl = new Xolotl(gateway.url, async () => gateway.key);
  try {
    // 1. Reads (accounts and clock probe) recover after one lost connection.
    for (const [label, run] of [
      ["accounts", () => xolotl.accounts()],
      ["clock", () => xolotl.clock()],
    ] as const) {
      let hits = 0;
      gateway.onHttp = (req) => {
        hits++;
        if (hits === 1) {
          req.socket.resetAndDestroy();
          return true;
        }
        return false;
      };
      await run();
      assert.equal(hits, 2, `${label}: expected 1 retry after lost connection`);
    }

    // 1b. Connection lost mid-body also retries once.
    let midBodyHits = 0;
    gateway.onHttp = (req) => {
      midBodyHits++;
      if (midBodyHits === 1) {
        req.socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 80\r\n\r\n[{"account_id":"partial"', () => req.socket.destroy());
        return true;
      }
      return false;
    };
    await xolotl.accounts();
    assert.equal(midBodyHits, 2, "mid-body reset must retry once");

    // 2. Two lost connections in a row fail after 2 attempts.
    let doubleHits = 0;
    gateway.onHttp = (req) => {
      doubleHits++;
      req.socket.resetAndDestroy();
      return true;
    };
    await assert.rejects(xolotl.accounts(), /does not answer\.$/u);
    assert.equal(doubleHits, 2);

    // 3. Write (PUT /admin/holds) is never repeated on a lost connection.
    let putHits = 0;
    gateway.onHttp = (req) => {
      if (req.method === "PUT") {
        putHits++;
        req.socket.resetAndDestroy();
        return true;
      }
      return false;
    };
    await assert.rejects(xolotl.hold([]), /does not answer\.$/u);
    assert.equal(putHits, 1, "PUT /admin/holds must not be repeated");
  } finally {
    await gateway.stop();
  }
});

test("held resets that refill the same and expire together are one entry, and what an older Xolotl or an unknown kind leaves open stays so", async () => {
  const gateway = await XolotlStandIn.start(() => 100);
  const xolotl = new Xolotl(gateway.url, async () => gateway.key);
  const held = async (heldResets: NonNullable<(typeof gateway.reads)[number]["heldResets"]>) => {
    gateway.reads.push({ at: 50, provider: "claude", windows: [], heldResets });
    return (await xolotl.accounts())[0]!.heldResets;
  };
  try {
    const fable = { expiresAt: 900, count: 1, refills: ["7d-fable"], givesBackWeekly: true };
    assert.deepEqual(await held([fable, fable, { ...fable, expiresAt: 901 }, { expiresAt: 900, count: 2, refills: ["7d", "5h"] }, { expiresAt: 900, count: 1, refills: ["5h", "7d"] }, { expiresAt: 900, count: 1, refills: null }]), [
      { expiresAt: 900, count: 2, refills: ["7d-fable"], givesBack: true },
      { expiresAt: 901, count: 1, refills: ["7d-fable"], givesBack: true },
      { expiresAt: 900, count: 3, refills: ["5h", "7d"], givesBack: false },
      { expiresAt: 900, count: 1, refills: null, givesBack: false },
    ]);
    assert.deepEqual(await held([{ expiresAt: 900, count: 1 }, { expiresAt: 900, count: 1 }]), [{ expiresAt: 900, count: 2, refills: null, givesBack: false }]);
  } finally {
    await gateway.stop();
  }
});
