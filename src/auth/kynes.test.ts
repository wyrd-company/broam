import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, suite, test } from "node:test";

import { KynesVerifier } from "./kynes.ts";

const KEY = "ed25519/0000000000000000000000000000000000000000000000000000000000000000";
const TOKEN = "kynes.alice.SECRET_TOKEN_PAYLOAD_DO_NOT_LOG_987654";

suite("KynesVerifier", () => {
  let dir: string;
  let logs: string[];
  const log = {
    good: (system: string, text: string) => void logs.push(`${system}: ${text}`),
    bad: (system: string, text: string) => void logs.push(`${system}: ${text}`),
    plain: (system: string, text: string) => void logs.push(`${system}: ${text}`),
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "broam-kynes-test-"));
    logs = [];
  });
  afterEach(() => {
    assert.ok(!logs.some((line) => line.includes("SECRET_TOKEN_PAYLOAD")), `Token leaked in logs: ${logs.join("\n")}`);
    rmSync(dir, { recursive: true, force: true });
  });

  /** Writes an executable node script acting as a stub `kynes` binary. */
  const stub = (body: string): string => {
    const file = join(dir, "kynes-stub.mjs");
    writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
    chmodSync(file, 0o755);
    return file;
  };

  test("returns not-configured, malformed, and unknown-operator before spawning kynes", async () => {
    const unconfigured = new KynesVerifier({ config: undefined, stateDir: dir, log });
    assert.equal((await unconfigured.verify({ token: TOKEN, workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null })).check.result, "not-configured");

    const verifier = new KynesVerifier({
      config: { "pinned-keys": { alice: KEY }, revocation: "skip" },
      stateDir: dir,
      program: "/nonexistent/kynes",
      log,
    });
    assert.equal((await verifier.verify({ token: "not-a-token", workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null })).check.result, "malformed");
    assert.equal((await verifier.verify({ token: "kynes.bob.abc123", workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null })).check.result, "unknown-operator");
  });

  test("accepts valid token, verifies isolated env and stdin, and enforces close_authority_from", async () => {
    const capture = join(dir, "captured.json");
    const prog = stub(`
      import { readFileSync, writeFileSync } from "node:fs";
      const stdin = readFileSync(0, "utf8").trim();
      writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, stdin }));
      console.log(JSON.stringify({
        valid: true,
        operator: "alice",
        label: "Close checkout",
        issued: "2027-03-01T10:00:00Z",
        expires: "2027-03-02T10:00:00Z",
        subject: "t3-thread:lead",
        recipient: "t3-thread:thread:child-1",
        delegations: [{ from: "t3-thread:lead", to: "t3-thread:thread:child-1" }],
        "holder-checked": true,
        "revocation-checked": true,
        grants: [{ name: "close-epic", value: "bdg_1", held: true }],
      }));
    `);
    const prevOffline = process.env["KYNES_OFFLINE"];
    process.env["KYNES_OFFLINE"] = "1";
    try {
      const verifier = new KynesVerifier({
        config: { "pinned-keys": { alice: KEY }, "service-url": "https://kynes.example.com", revocation: "required", timeout: "5s" },
        stateDir: dir,
        program: prog,
        log,
      });
      const ok = await verifier.verify({ token: TOKEN, workspace: "ws-1", thread: "thread:child-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null });
      assert.equal(ok.outcome, "accepted");
      if (ok.outcome === "accepted") {
        assert.equal(ok.authority.operator, "alice");
        assert.equal(ok.authority.grant, "close-epic=bdg_1");
        assert.equal(ok.authority["revocation-checked"], true);
      }

      const seen = JSON.parse(readFileSync(capture, "utf8")) as { argv: string[]; env: Record<string, string>; stdin: string };
      assert.equal(seen.stdin, TOKEN);
      assert.equal(seen.env["KYNES_OFFLINE"], undefined);
      assert.ok(seen.argv.includes("--token-stdin"));
      assert.ok(seen.argv.includes("t3-thread:thread:child-1"));
      assert.ok(seen.argv.includes("close-epic=bdg_1"));
      assert.ok(!seen.argv.some((arg) => arg.includes("SECRET_TOKEN_PAYLOAD")));

      // Enforces close_authority_from (issued <= closeAuthorityFrom -> issued-too-early)
      const issuedSec = Math.floor(Date.parse("2027-03-01T10:00:00Z") / 1000);
      const tooEarly = await verifier.verify({ token: TOKEN, workspace: "ws-1", thread: "thread:child-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: issuedSec });
      assert.equal(tooEarly.outcome, "refused");
      assert.equal(tooEarly.check.result, "issued-too-early");
    } finally {
      if (prevOffline === undefined) delete process.env["KYNES_OFFLINE"];
      else process.env["KYNES_OFFLINE"] = prevOffline;
    }
  });

  test("validates exit-1 reason against 8-value enum with unavailable fallback, handles exit 4, and bounds queue depth", async () => {
    const exitWith = (code: number, payload: unknown): string => stub(`console.log(${JSON.stringify(JSON.stringify(payload))}); process.exit(${code});`);

    const revoked = new KynesVerifier({ config: { "pinned-keys": { alice: KEY }, revocation: "skip" }, stateDir: dir, program: exitWith(1, { valid: false, reason: "revoked" }), log });
    assert.equal((await revoked.verify({ token: TOKEN, workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null })).check.result, "revoked");

    const unknownReason = new KynesVerifier({ config: { "pinned-keys": { alice: KEY }, revocation: "skip" }, stateDir: dir, program: exitWith(1, { valid: false, reason: "future-reason" }), log });
    assert.equal((await unknownReason.verify({ token: TOKEN, workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null })).check.result, "unavailable");

    const notHeld = new KynesVerifier({ config: { "pinned-keys": { alice: KEY }, revocation: "skip" }, stateDir: dir, program: exitWith(4, { valid: true }), log });
    assert.equal((await notHeld.verify({ token: TOKEN, workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null })).check.result, "not-held");

    // Bound queue depth
    const slow = stub(`setTimeout(() => process.exit(4), 300);`);
    const bounded = new KynesVerifier({ config: { "pinned-keys": { alice: KEY }, revocation: "skip", timeout: "2s" }, stateDir: dir, program: slow, maxQueueDepth: 1, log });
    const [first, second] = await Promise.all([
      bounded.verify({ token: TOKEN, workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null }),
      bounded.verify({ token: TOKEN, workspace: "ws-1", thread: "t-2", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null }),
    ]);
    assert.equal(first.check.result, "not-held");
    assert.equal(second.check.result, "unavailable");
  });

  test("rejects malformed token using the real installed kynes binary when available", async () => {
    const verifier = new KynesVerifier({
      config: { "pinned-keys": { alice: KEY }, revocation: "skip", timeout: "5s" },
      stateDir: dir,
      log,
    });
    const res = await verifier.verify({ token: "kynes.alice.notavalidbiscuit", workspace: "ws-1", thread: "t-1", budgetId: "bdg_1", budgetName: "Checkout", closeAuthorityFrom: null });
    assert.equal(res.outcome, "refused");
    assert.equal(res.check.result, "malformed");
  });
});
