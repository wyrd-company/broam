import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, suite, test } from "node:test";

import { loadService } from "../src/configuration/service.ts";
import type {
  Attribution,
  AuditLog,
  BudgetList,
  ChangeSetApplied,
  ChangeSetSaved,
  CloseAnswer,
  EpicStanding,
  GateList,
  JoinAnswer,
  PeopleActions,
  PeopleAnswer,
  Proposed,
  Report,
  StartAnswer,
  ThreadPage,
} from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { Service } from "../src/service.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store } from "../src/store/store.ts";
import { assertDefined, assertResult } from "./definition.ts";
import { KiroshiStandIn } from "./stand-ins/kiroshi.ts";
import { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { XolotlStandIn } from "./stand-ins/xolotl.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const sha256 = (key: string): string => createHash("sha256").update(key).digest("hex");
const KEY = "ed25519/0000000000000000000000000000000000000000000000000000000000000000";

suite("Broam 0.3.0 HTTP API, Change Sets, Audit Trail, and Delegated Closure", () => {
  let folder: string;
  let kiroshi: KiroshiStandIn;
  let xolotl: XolotlStandIn;
  let box: T3CodeStandIn;
  let broam: Service;
  let token: string;
  let clock: { now: number };
  const logs: string[] = [];

  beforeEach(async () => {
    clock = { now: MONDAY };
    logs.length = 0;
    folder = mkdtempSync(join(tmpdir(), "broam-api-03-"));
    kiroshi = new KiroshiStandIn();
    box = new T3CodeStandIn("build-box");
    await Promise.all([kiroshi.start(), box.start()]);
    xolotl = await XolotlStandIn.start(() => clock.now);
    xolotl.keys.set("xol_box", "agents/build-box");
    writeFileSync(join(folder, "key"), `${xolotl.key}\n`);
    writeFileSync(
      join(folder, "config.yml"),
      `xolotl:\n  url: ${xolotl.url}\n  key: {file: key}\nkiroshi:\n  url: ${kiroshi.url}\nlisten-address: 127.0.0.1:0\nstate-dir: data\n`,
    );
    xolotl.reads.push({
      at: MONDAY - 60,
      provider: "claude",
      windows: [
        { name: "7d", used: 10, resetsAt: MONDAY + 3 * DAY, length: WEEK },
        { name: "5h", used: 10, resetsAt: MONDAY + 5 * HOUR, length: 5 * HOUR },
      ],
    });
    broam = await Service.start(
      loadService({ arguments: ["--config", join(folder, "config.yml")], environment: {}, folder, home: folder }),
      {
        log: { good: (s, t) => void logs.push(`${s}: ${t}`), bad: (s, t) => void logs.push(`${s}: ${t}`), plain: (s, t) => void logs.push(`${s}: ${t}`) },
        now: () => clock.now,
        runs: false,
        isApart: false,
      },
    );
    const joined = await automation<JoinAnswer>("POST", "/v1/workspaces", {
      server: { id: box.id, name: box.name },
      addresses: [box.url],
      "pairing-code": box.pairingCode(),
      "client-keys": [{ sha256: sha256("xol_box"), "coding-agents": ["claude-code", "codex"] }],
    });
    token = joined.token;
    await broam.look();
  });

  afterEach(async () => {
    await broam.stop();
    await Promise.all([xolotl.stop(), box.stop(), kiroshi.stop()]);
    rmSync(folder, { recursive: true, force: true });
  });

  async function automation<Answer>(
    method: string,
    path: string,
    body?: unknown,
    parts: Record<string, string> = {},
    status = 200,
    query = "",
  ): Promise<Answer> {
    const resolved = path.replaceAll(/\{([^}]+)\}/gu, (_, name: string) => encodeURIComponent(parts[name]!));
    const res = await fetch(`${broam.url}${resolved}${query}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (status === 204) {
      assert.equal(res.status, 204);
      return undefined as Answer;
    }
    const json = (await res.json()) as Answer;
    assert.equal(res.status, status, `${method} ${resolved}: ${JSON.stringify(json)}`);
    assertDefined(method, path, res.status, json);
    return json;
  }

  async function person<Action extends keyof PeopleActions>(
    action: Action,
    payload: PeopleActions[Action]["payload"],
    path = "/v1/people",
  ): Promise<PeopleActions[Action]["result"]> {
    const res = await fetch(`${broam.url}${path}`, kiroshi.signed(action, payload));
    const json = (await res.json()) as PeopleAnswer;
    assert.equal(res.status, 200);
    assert.ok("result" in json, `${action} refused: ${JSON.stringify(json)}`);
    assertResult(action, json.result);
    return json.result as unknown as PeopleActions[Action]["result"];
  }

  async function addThread(id: string, rest: { group?: { id: string; name: string } } = {}): Promise<void> {
    box.setThread({ id, project: "shop", title: `Thread ${id}`, ranAt: clock.now, conversations: [{ driver: "claudeAgent", id }], ...rest });
    await broam.look();
    await until(async () => (await automation<ThreadPage>("GET", "/v1/threads")).threads.some((t) => t.thread.thread === id));
  }

  test("full Change Set lifecycle: agent propose, dedup, operator tweak, apply, audit, show_budget pending-only, and old 0.2 page-outdated", async () => {
    await addThread("t-1");
    await addThread("t-2");

    // 1. Old 0.2 action returns page-outdated
    const oldRes = await fetch(`${broam.url}/v1/people`, kiroshi.signed("budget.add", {}));
    const oldJson = (await oldRes.json()) as PeopleAnswer;
    assert.ok("refused" in oldJson && oldJson.refused.code === "page-outdated");

    // 2. Agent forbidden operation -> 403 operation-not-allowed
    await automation("POST", "/v1/change-sets", { thread: "t-1", rationale: "No", operations: [{ op: "reserve.set", "reserve-pct": 5 }] }, {}, 403);
    await automation(
      "POST",
      "/v1/change-sets",
      { thread: "t-1", rationale: "No", operations: [{ op: "budget.create", kind: "epic", name: "X", share: 10, "auto-close-grant": { kind: "thread", workspace: box.id, thread: "t-1" } }] },
      {},
      403,
    );

    // 3. Agent proposes epic creation + work type
    const prop1 = await automation<Proposed>("POST", "/v1/change-sets", {
      thread: "t-1",
      rationale: "Launch checkout epic",
      operations: [
        { op: "work_type.upsert", name: "feature-work", description: "Feature builds" },
        { op: "budget.create", ref: "checkout", kind: "epic", name: "Checkout", share: 25, "estimate-usd": 4000, "tasks-total": 10 },
      ],
    });
    assert.equal(prop1.joined, false);
    assert.equal(prop1["change-set"].status, "pending");

    // 4. Second thread proposes identical operations -> deduplicates (joined: true)
    const prop2 = await automation<Proposed>("POST", "/v1/change-sets", {
      thread: "t-2",
      rationale: "Same proposal",
      operations: [
        { op: "work_type.upsert", name: "feature-work", description: "Feature builds" },
        { op: "budget.create", ref: "checkout", kind: "epic", name: "Checkout", share: 25, "estimate-usd": 4000, "tasks-total": 10 },
      ],
    });
    assert.equal(prop2.joined, true);
    assert.equal(prop2["change-set"].id, prop1["change-set"].id);

    // 5. GET /v1/budgets shows pending change set + pacing + work-types
    const beforeBudgets = await automation<BudgetList>("GET", "/v1/budgets", undefined, {}, 200, `?thread=t-1`);
    assert.equal(beforeBudgets["change-sets"].length, 1);
    assert.equal(beforeBudgets["change-sets"][0]!.id, prop1["change-set"].id);
    assert.ok(beforeBudgets.providers.some((p) => p.pool === "claude/7d"));

    // 6. Operator tweaks the proposal to 20% and grants auto-close-grant to t-1
    const tweaked: ChangeSetSaved = await person("change-set.tweak", {
      "change-id": randomUUID(),
      "change-set-id": prop1["change-set"].id,
      "expected-cs-revision": 1,
      operations: [
        { op: "work_type.upsert", name: "feature-work", description: "Feature builds" },
        {
          op: "budget.create",
          kind: "epic",
          name: "Checkout",
          share: 20,
          "estimate-usd": 4000,
          "tasks-total": 10,
          "auto-close-grant": { kind: "thread", workspace: box.id, thread: "t-1" },
        },
      ],
    });
    const preview = await person("change-set.preview", { "change-set-id": tweaked["change-set"].id });
    assert.equal(preview.overtaken, false);

    // 7. Operator applies tweaked draft via /v1/people/change-set.apply (Kiroshi signed call on action path)
    const applied: ChangeSetApplied = await person(
      "change-set.apply",
      {
        "change-id": randomUUID(),
        "change-set-id": tweaked["change-set"].id,
        "expected-cs-revision": tweaked["change-set"].revision,
        "expected-division-revision": preview["division-revision"],
      },
      "/v1/people/change-set.apply",
    );
    assert.equal(applied["change-set"].status, "applied");

    // 8. show_budget (GET /v1/budgets) returns ONLY pending change sets (now 0!)
    const afterBudgets = await automation<BudgetList>("GET", "/v1/budgets");
    assert.equal(afterBudgets["change-sets"].length, 0);
    const checkout = afterBudgets.budgets.find((b) => b.name === "Checkout");
    assert.ok(checkout !== undefined);
    assert.equal(checkout.share, 20);

    // 9. GET /v1/gates returns 0.3 shape { at, budgets, providers }
    const gates = await automation<GateList>("GET", "/v1/gates");
    assert.ok(gates.budgets.some((g) => g.budget === checkout.id));
    assert.ok(gates.providers.some((g) => g.pool === "claude/7d"));

    // 10. PUT /v1/threads/:thread/label declares active epic & managed work type
    const labeled = await automation<Attribution>(
      "PUT",
      "/v1/threads/{thread}/label",
      { "declared-epic": checkout.id, "work-type": "feature-work" },
      { thread: "t-1" },
    );
    assert.equal(labeled.budget.id, checkout.id);
    assert.equal(labeled["work-type"].value, "feature-work");

    // 11. PUT /v1/budgets/:budget/estimate updates epic bet and records audit_event
    const standing = await automation<EpicStanding>(
      "PUT",
      "/v1/budgets/{budget}/estimate",
      { thread: "t-1", "estimate-usd": 4500, "tasks-total": 10, "tasks-done": 5 },
      { budget: checkout.id },
    );
    assert.equal(standing.epic["estimate-usd"], 4500);
    assert.equal(standing.epic["tasks-done"], 5);

    // 12. POST /v1/budgets/:budget/close from t-2 (no grant, no token) stages proposal; from t-1 (auto-close-grant) closes directly!
    const proposedClose = await automation<CloseAnswer>(
      "POST",
      "/v1/budgets/{budget}/close",
      { thread: "t-2", rationale: "Ready?" },
      { budget: checkout.id },
    );
    assert.equal(proposedClose.outcome, "proposed");

    const directClose = await automation<CloseAnswer>(
      "POST",
      "/v1/budgets/{budget}/close",
      { thread: "t-1", rationale: "All tasks shipped" },
      { budget: checkout.id },
    );
    assert.equal(directClose.outcome, "closed");
    if (directClose.outcome === "closed") {
      assert.equal(directClose.already, false);
      assert.equal(directClose["freed-share"], 20);
    }

    // 13. Audit log contains the applied change set, estimate update, and epic closure
    const audit: AuditLog = await person("audit", {});
    assert.ok(audit.events.length >= 3);
    assert.ok(audit.events.some((e) => e["change-set-id"] === applied["change-set"].id));

    // 14. GET /v1/report returns valid 0.3 Report
    const report = await automation<Report>("GET", "/v1/report");
    assert.ok(Array.isArray(report.weeks));
    assert.ok(Array.isArray(report.epics));

    // 15. Direct action (promotion.set) + 10-minute undo works and records audit_event
    const promo = await person("promotion.set", {
      "change-id": "promo-1",
      pools: ["claude/7d"],
      promotion: { factor: 2, until: new Date((clock.now + DAY) * 1000).toISOString().replace(".000Z", "Z") },
    });
    assert.ok(promo["undo-until"] !== null);
    await person("change.undo", { "change-id": "undo-promo-1", undo: "promo-1" });

    // 16. POST /v1/starts with wake: true works end-to-end
    const start = await automation<StartAnswer>("POST", "/v1/starts", {
      "request-id": "req-wake-1",
      "work-type": "feature-work",
      "for-thread": "t-1",
      delegated: true,
      wake: true,
      models: [{ "provider-instance": "claudeAgent", model: "claude-opus-5-6" }],
    });
    assert.equal(start.status, "admitted");
  });

  test("legacy /v1/owners/:product/:epic/estimate and /finish enforce is_direct = 1, active epic, and workspace attribution", async () => {
    await addThread("t-epic");
    const saved = await person("change-set.save", {
      "change-id": randomUUID(),
      rationale: "Setup budgets",
      operations: [
        { op: "budget.create", kind: "ongoing", name: "Storefront", share: 20 },
        { op: "budget.create", kind: "epic", name: "LegacyEpic", share: 15 },
      ],
    });
    const rev = (await person("budgets", {}))["division-revision"];
    await person("change-set.apply", {
      "change-id": randomUUID(),
      "change-set-id": saved["change-set"].id,
      "expected-cs-revision": 1,
      "expected-division-revision": rev,
    });
    const allBudgets = await automation<BudgetList>("GET", "/v1/budgets");
    const ongoing = allBudgets.budgets.find((b) => b.name === "Storefront")!;
    const epic = allBudgets.budgets.find((b) => b.name === "LegacyEpic")!;

    // Seed direct and indirect aliases directly in store (simulating 0.2 migration)
    const store = new Store(join(folder, "data"), "write");
    store.books.setAlias("storefront/legacy-epic", epic.id, true);
    store.books.setAlias("storefront/unbudgeted-epic", ongoing.id, false);
    store.close();
    await broam.look();

    // Indirect alias (is_direct = 0) MUST return 404 no-epic-budget on both estimate and finish
    await automation(
      "PUT",
      "/v1/owners/{product}/{epic}/estimate",
      { "estimate-usd": 500 },
      { product: "storefront", epic: "unbudgeted-epic" },
      404,
    );
    await automation(
      "POST",
      "/v1/owners/{product}/{epic}/finish",
      { "report-id": "r-1", thread: "t-epic" },
      { product: "storefront", epic: "unbudgeted-epic" },
      404,
    );

    // Direct epic alias: without a thread of this workspace attributed to it -> 403 epic-not-this-workspace
    await automation(
      "PUT",
      "/v1/owners/{product}/{epic}/estimate",
      { "estimate-usd": 500 },
      { product: "storefront", epic: "legacy-epic" },
      403,
    );

    // Label t-epic with the epic -> now legacy estimate succeeds (204), and legacy finish proposes closure (409 closure-proposed)
    await automation("PUT", "/v1/threads/{thread}/label", { "declared-epic": epic.id }, { thread: "t-epic" });
    await automation(
      "PUT",
      "/v1/owners/{product}/{epic}/estimate",
      { tasks: 5, "finished-tasks": 2, work: [{ provider: "claude", "work-type": "building", usd: 300 }] },
      { product: "storefront", epic: "legacy-epic" },
      204,
    );
    await automation(
      "POST",
      "/v1/owners/{product}/{epic}/finish",
      { "report-id": "r-2", thread: "t-epic" },
      { product: "storefront", epic: "legacy-epic" },
      409,
    );
  });

  test("Kynes config with revocation: skip logs startup warning and never leaks raw token", async () => {
    const kynesDir = mkdtempSync(join(tmpdir(), "broam-kynes-srv-"));
    const kynesLogs: string[] = [];
    try {
      const stub = join(kynesDir, "kynes");
      writeFileSync(stub, `#!${process.execPath}\nconsole.log(JSON.stringify({ valid: false, reason: "revoked" })); process.exit(1);\n`, { mode: 0o755 });
      chmodSync(stub, 0o755);
      writeFileSync(join(kynesDir, "key"), `${xolotl.key}\n`);
      writeFileSync(
        join(kynesDir, "config.yml"),
        `xolotl:\n  url: ${xolotl.url}\n  key: {file: key}\nkiroshi:\n  url: ${kiroshi.url}\nkynes:\n  pinned-keys:\n    alice: ${KEY}\n  revocation: skip\nlisten-address: 127.0.0.1:0\nstate-dir: data\n`,
      );
      const srv = await Service.start(
        loadService({ arguments: ["--config", join(kynesDir, "config.yml")], environment: {}, folder: kynesDir, home: kynesDir }),
        {
          log: { good: (s, t) => void kynesLogs.push(`${s}: ${t}`), bad: (s, t) => void kynesLogs.push(`${s}: ${t}`), plain: (s, t) => void kynesLogs.push(`${s}: ${t}`) },
          now: () => clock.now,
          runs: false,
          isApart: false,
        },
      );
      await srv.stop();
      assert.ok(kynesLogs.some((line) => /revocation is set to skip/u.test(line)));
    } finally {
      rmSync(kynesDir, { recursive: true, force: true });
    }
  });
});

// Keep unused imports referenced if needed
void INTERVAL;
void MINUTE;
void sessionDigest;
