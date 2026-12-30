import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, beforeEach, suite, test } from "node:test";

import { ConfigurationError } from "../src/configuration/configuration.ts";
import { loadService } from "../src/configuration/service.ts";
import type { JoinAnswer, Overview, PeopleAnswer } from "../src/interface/http-api.generated.ts";
import type { Log } from "../src/log.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK } from "../src/pools/types.ts";
import { Service } from "../src/service.ts";
import { Store } from "../src/store/store.ts";
import { TurnStore } from "../src/store/turn-store.ts";
import { VERSION } from "../src/version.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { assertDefined, assertResult } from "./definition.ts";
import { KiroshiStandIn } from "./stand-ins/kiroshi.ts";
import { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { XolotlStandIn } from "./stand-ins/xolotl.ts";
import { until } from "./until.ts";

/** A Monday at 09:00:00 UTC. */
const MONDAY = Date.UTC(2027, 2, 1, 9) / 1000;
const sha256 = (key: string): string => createHash("sha256").update(key).digest("hex");

suite("Broam with stand-ins for Xolotl, Kiroshi and T3 Code", () => {
  const kiroshi = new KiroshiStandIn();
  const clock = { now: MONDAY };
  let xolotl: XolotlStandIn;
  let box: T3CodeStandIn;
  let folder: string;
  let broam: Service;
  const said: string[] = [];
  const log: Log = { good: (system, text) => void said.push(`✓ ${system} ${text}`), bad: (system, text) => void said.push(`✗ ${system} ${text}`), plain: (system, text) => void said.push(`- ${system} ${text}`) };

  before(() => kiroshi.start());
  after(() => kiroshi.stop());
  beforeEach(async () => {
    clock.now = MONDAY;
    said.length = 0;
    folder = mkdtempSync(join(tmpdir(), "broam-service-"));
    xolotl = await XolotlStandIn.start(() => clock.now);
    xolotl.keys.set("xol_box", "agents/build-box");
    xolotl.keys.set("xol_other", "agents/other");
    box = await new T3CodeStandIn("build-box").start();
    writeFileSync(join(folder, "key"), `${xolotl.key}\n`);
    writeFileSync(join(folder, "config.yml"), `xolotl:\n  url: ${xolotl.url}\n  key: {file: key}\nkiroshi:\n  url: ${kiroshi.url}\nlisten-address: 127.0.0.1:0\nstate-dir: data\n`);
    broam = await start();
  });
  afterEach(async () => {
    await broam.stop();
    await Promise.all([xolotl.stop(), box.stop()]);
    rmSync(folder, { recursive: true, force: true });
  });

  const start = (options: { readonly runs?: boolean } = {}): Promise<Service> => Service.start(loadService({ arguments: ["--config", join(folder, "config.yml")], environment: {}, folder, home: folder }), { log, now: () => clock.now, runs: false, isApart: false, ...options });

  /** Asks Broam, and checks that its answer is as the definition has it. */
  const ask = async <Body>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ readonly status: number; readonly body: Body }> => {
    const answer = await fetch(`${broam.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const read = (await answer.json()) as Body;
    assertDefined("POST", path, answer.status, read);
    return { status: answer.status, body: read };
  };
  const joining = (server: T3CodeStandIn, changed: Record<string, unknown> = {}): Record<string, unknown> => ({ server: { id: server.id, name: server.name }, addresses: [server.url], "pairing-code": server.pairingCode(), "client-keys": [{ sha256: sha256("xol_box"), "coding-agents": ["claude-code", "codex"] }], ...changed });
  const join_ = async (server: T3CodeStandIn, changed?: Record<string, unknown>): Promise<JoinAnswer> => {
    const { status, body } = await ask<JoinAnswer>("/v1/workspaces", joining(server, changed));
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  const trial = (token: string): Promise<{ readonly status: number }> => ask("/v1/turns", { "coding-agent": "claude-code", conversation: "broam-hook-setup", "waits-for": 2000, trial: true }, { authorization: `Bearer ${token}` });
  const people = async (call: ReturnType<KiroshiStandIn["signed"]>, path = "/v1/people", headers: Record<string, string> = {}): Promise<PeopleAnswer> => {
    const answer = await fetch(`${broam.url}${path}`, { ...call, headers: { ...call.headers, ...headers } });
    const body = (await answer.json()) as PeopleAnswer;
    assertDefined("POST", path, answer.status, body);
    return body;
  };
  const read = async (): Promise<Overview> => {
    const answer = await people(kiroshi.signed("overview"));
    assert.ok("result" in answer, JSON.stringify(answer));
    assertResult("overview", answer.result);
    return answer.result as unknown as Overview;
  };
  const refusedCode = (answer: PeopleAnswer): string | undefined => ("refused" in answer ? answer.refused.code : undefined);

  /** Claude's week as Xolotl reads it: whole percents, a minute before each interval ends. */
  const readClaude = (used: number, at = clock.now): void => void xolotl.reads.push({ at, provider: "claude", windows: [{ name: "5h", used: (used % 5) * 3, resetsAt: MONDAY + (Math.floor((at - MONDAY) / (5 * HOUR)) + 1) * 5 * HOUR, length: 5 * HOUR }, { name: "7d", used, resetsAt: MONDAY + WEEK, length: WEEK }], heldResets: [{ expiresAt: MONDAY + 2 * WEEK, count: 1 }] });
  /** Work at a percent an hour until a time: two thirds of it in one thread, a quarter of the rest in a terminal, and the others' by a key that has not joined. */
  const work = (to: number): void => {
    for (let at = clock.now; at < to; at += INTERVAL) {
      xolotl.log.push({ at, client: "agents/build-box", session: sessionDigest("claude-code", "conversation-1"), price: 6 });
      xolotl.log.push({ at: at + 1, client: "agents/build-box", session: "f".repeat(32), price: 2 });
      xolotl.log.push({ at: at + 2, client: "agents/laptop", session: "e".repeat(32), price: 1 });
      readClaude(Math.floor((at + INTERVAL - MONDAY) / HOUR + 1e-9), at + INTERVAL - MINUTE);
    }
    clock.now = to;
  };

  test("a person sees every pool with its use, its age, its reset and its forecast, divided by project", async () => {
    box.projects.set("shop", "Storefront");
    box.setThread({ id: "t1", project: "shop", ranAt: MONDAY, group: { id: "g-checkout", name: "Checkout" }, conversations: [{ driver: "claudeAgent", id: "conversation-1" }] });
    await join_(box);
    work(MONDAY + 2 * DAY);
    await broam.look();
    await until(async () => (await broam.look(), (await read()).workspaces[0]!.projects[0]?.used.length === 1));

    const page = await read();
    const [claude] = page.division.pools;
    assert.deepEqual({ id: claude!.id, name: claude!.name, used: claude!.used, estimated: claude!.estimated, "read-at": claude!["read-at"], "began-at": claude!["began-at"], "resets-at": claude!["resets-at"], "even-pace": claude!["even-pace"], outside: claude!.outside, "not-divided": claude!["not-divided"] }, {
      id: "claude/7d", name: "Claude", used: 48, estimated: false, "read-at": "2027-03-03T08:59:00Z", "began-at": "2027-03-01T09:00:00Z", "resets-at": "2027-03-08T09:00:00Z", "even-pace": 25.7, outside: 0, "not-divided": 0,
    });
    assert.ok(Math.abs(claude!.forecast! - 168) < 3);
    assert.ok(Math.abs(Date.parse(claude!["reaches-reserve-at"]!) / 1000 - (MONDAY + 90 * HOUR)) < 2 * HOUR);
    assert.deepEqual(claude!.short.map(({ id, name, used }) => [id, name, used]), [["claude/5h", "5-hour limit", 9]]);

    const own = page.division.budgets.map(({ id, pools }) => [id, pools[0]!.own.used, pools[0]!.own.state]);
    assert.deepEqual(own, [["unassigned", 48 - claude!["before-measuring"], "open"]]);
    const usedBy = (uses: readonly { readonly used: number }[]): number => uses[0]?.used ?? 0;
    const { projects, "without-thread": terminal } = page.workspaces[0]!;
    assert.deepEqual(projects.map(({ name }) => name), ["Storefront"]);
    assert.ok(Math.abs(usedBy(projects[0]!.used) - 32) < 0.6 && Math.abs(usedBy(terminal) - 10.7) < 0.6, JSON.stringify([projects, terminal]));
    assert.deepEqual(page.unjoined.map((one) => one["client-id"]), ["agents/laptop"]);
    assert.ok(Math.abs(usedBy(page.unjoined[0]!.used) - 5.3) < 0.6);
    assert.deepEqual(page["thread-groups"], [{ id: "g-checkout", name: "Checkout", "covered-by": null }]);
    const [held, ...others] = page.resets;
    assert.deepEqual([{ ...held, "claim-by": null }, others], [{ provider: { id: "claude", name: "Claude" }, count: 1, "expires-at": "2027-03-15T09:00:00Z", "claim-by": null, because: "runs-out", pool: "claude/7d" }, []]);
    assert.ok(Math.abs(Date.parse(held!["claim-by"]!) - Date.parse(claude!["reaches-reserve-at"]!)) < 1000, "it is worth claiming when the pool is down to its reserve");
    assert.equal(page["join-command"], `npx @wyrd-company/broam-hook setup ${broam.url}`);
  });

  test("a thread that was read before its conversation was known gets its use once its run is over", async () => {
    await join_(box);
    const thread = { id: "t1", project: "shop", ranAt: MONDAY };
    box.setThread({ ...thread, isRunning: true });
    work(MONDAY + 2 * HOUR);
    await until(async () => (await broam.look(), box.detailsRead.length > 0));
    await broam.look();
    assert.deepEqual(box.detailsRead, ["t1"]);
    const inProject = async (): Promise<number> => (await read()).workspaces[0]!.projects.find(({ id }) => id === "shop")?.used[0]?.used ?? 0;
    assert.equal(await inProject(), 0);
    box.setThread({ ...thread, conversations: [{ driver: "claudeAgent", id: "conversation-1" }] });
    await until(async () => (await broam.look(), (await inProject()) > 0));
    assert.deepEqual(box.detailsRead, ["t1", "t1"]);
  });

  test("a pool that has never been read is unknown, and not zero", async () => {
    assert.deepEqual((await read()).division.pools, []);
    xolotl.reads.push({ at: MONDAY - 1, provider: "codex", windows: [{ name: "7d", used: 12, resetsAt: MONDAY - 1, length: WEEK }] });
    xolotl.log.push({ at: MONDAY, provider: "codex", model: "gpt-6.2-sol", price: 3 });
    clock.now += INTERVAL + 1;
    await broam.look();
    const [codex] = (await read()).division.pools;
    assert.deepEqual([codex!.name, codex!.used, codex!.estimated, codex!.forecast, codex!.outside], ["Codex", null, true, null, null], "its week ended, and nothing tells what was used since");
  });

  test("a provider whose account was never read is said to be unread, with its models, and has no pool", async () => {
    await join_(box);
    xolotl.reads.push({ at: clock.now - 1, provider: "claude", windows: [] });
    xolotl.log.push({ at: MONDAY, session: "z", price: 5, model: "claude-opus-5-6" }, { at: MONDAY, provider: "zai", session: "z", price: 5, model: "glm-5.2-air" });
    await broam.look();
    clock.now += INTERVAL + 1;
    await broam.look();
    const page = await read();
    assert.deepEqual([page.division.pools, page["unread-providers"]], [[], [{ provider: { id: "claude", name: "Claude" }, since: "2027-03-01T09:00:00Z" }]]);
    assert.deepEqual(page.models.map(({ model, "draws-on-a-pool": draws }) => [model, draws]).sort(), [["claude-opus-5-6", null], ["glm-5.2-air", false]]);

    xolotl.reads.push({ at: clock.now - 1, provider: "claude", windows: [{ name: "7d", used: 12, resetsAt: MONDAY + WEEK, length: WEEK }] });
    await broam.look();
    const then = await read();
    assert.deepEqual([then["unread-providers"], then.division.pools.map(({ name, used }) => [name, used]), then.models.map(({ model }) => model)], [[], [["Claude", 12]], ["glm-5.2-air"]]);
  });

  test("a stop of an hour changes nothing that a person sees once Broam is back", async () => {
    await join_(box);
    work(MONDAY + 7 * HOUR);
    await broam.look();
    work(MONDAY + 8 * HOUR + 10 * MINUTE);
    await broam.look();
    const { at: _at, caller: _caller, "join-command": _command, ...before } = await read();
    await broam.stop();
    rmSync(join(folder, "data"), { recursive: true });
    broam = await start();

    clock.now = MONDAY;
    await join_(box);
    // This one ran for seven hours, was stopped for one, and came back.
    clock.now = MONDAY + 7 * HOUR;
    await broam.look();
    await broam.stop();
    clock.now = MONDAY + 8 * HOUR + 10 * MINUTE;
    broam = await start();
    await broam.look();
    const { at: _later, caller: _otherCaller, "join-command": _other, ...after_ } = await read();
    assert.deepEqual(after_, before);
    const pool = after_.division.pools.find(({ id }) => id === "claude/7d")!;
    assert.equal(Math.round(((pool.outside ?? 0) + pool["before-measuring"] + pool["not-divided"] + after_.division.budgets[0]!.pools.find((one) => one.pool === pool.id)!.used) * 10) / 10, pool.used);
  });

  test("it says when it starts whether shares or limits are set", async () => {
    await join_(box);
    work(MONDAY + HOUR);
    await broam.look();
    assert.match(broam.readyLine, /^Ready on \S+:\d+\. Nothing waits until someone sets a share or a limit\.$/u);
    const saved = await people(kiroshi.signed("shares.save", { "change-id": "ready-line", changes: [{ target: { kind: "reserve" }, pool: null, share: 10 }], revision: (await read()).division.revision }));
    assert.ok("result" in saved, JSON.stringify(saved));
    await broam.stop();
    broam = await start();
    assert.match(broam.readyLine, /^Ready on \S+:\d+\. Shares and limits are set, so work can have to wait\.$/u);
  });

  test("the same server joins again, and its hook goes on working when the answer is lost", async () => {
    const first = await join_(box);
    assert.deepEqual({ ...first, token: "" }, { "broam-version": VERSION, workspace: { id: box.id, name: "build-box" }, address: box.url, "client-keys": [{ sha256: sha256("xol_box"), "client-id": "agents/build-box" }], held: true, "limits-set": false, token: "" });

    const lost = await join_(box);
    assert.equal((await trial(first.token)).status, 200, "nobody has used the second token");
    const third = await join_(box);
    assert.equal((await trial(first.token)).status, 200);
    assert.equal((await trial(third.token)).status, 200);
    for (const { token } of [first, lost]) assert.equal((await trial(token)).status, 401);
    assert.equal((await read()).workspaces.length, 1);

    // The new session is in effect: what the server has since is there.
    box.setThread({ id: "t9", project: "later", ranAt: clock.now });
    await until(async () => (await read()).workspaces[0]!.projects.some(({ id }) => id === "later"));
  });

  test("a second join with another key changes nothing until its token is used, also for another server", async () => {
    const other = await new T3CodeStandIn("other-box").start();
    const withKey = (key: string): Record<string, unknown> => ({ "client-keys": [{ sha256: sha256(key), "coding-agents": ["codex"] }] });
    try {
      const first = await join_(box);
      work(MONDAY + 5 * HOUR);
      await broam.look();
      const seen = async (): Promise<{ readonly without: number; readonly unjoined: readonly string[]; readonly clients: readonly string[] }> => {
        const page = await read();
        return { without: page.workspaces.find(({ id }) => id === box.id)!["without-thread"].find(({ pool }) => pool === "claude/7d")?.used ?? 0, unjoined: page.unjoined.map((one) => one["client-id"]), clients: page.workspaces.find(({ id }) => id === box.id)!["client-ids"] };
      };
      const before = await seen();
      assert.ok(before.without > 3);
      assert.deepEqual([before.unjoined, before.clients], [["agents/laptop"], ["agents/build-box"]]);

      const second = await join_(box, withKey("xol_other"));
      assert.deepEqual(await seen(), before);
      assert.equal((await ask("/v1/workspaces", joining(other))).status, 409, "the key of the token that still works");
      assert.equal((await ask("/v1/workspaces", joining(other, withKey("xol_other")))).status, 409, "the key that waits with the new token");
      assert.equal((await trial(first.token)).status, 200);

      clock.now += MINUTE;
      assert.equal((await trial(second.token)).status, 200);
      assert.deepEqual(await seen(), { ...before, clients: ["agents/other"] }, "what was used with the first key stays where it was");
      assert.equal((await ask("/v1/workspaces", joining(other))).status, 200, "the first key is free now");
      assert.deepEqual(await seen(), { ...before, clients: ["agents/other"] });
    } finally {
      await other.stop();
    }
  });

  test("two new tokens that are used at once leave the server of the later one followed, and only that", async () => {
    const [first, second, third] = [await new T3CodeStandIn("build-box", box.id).start(), await new T3CodeStandIn("build-box", box.id).start(), await new T3CodeStandIn("build-box", box.id).start()];
    try {
      await join_(first);
      await until(() => first.connected > 0);
      const tokens = [(await join_(second)).token, (await join_(third)).token];
      const answers = await Promise.all(tokens.map((token) => trial(token)));
      assert.deepEqual(answers.map(({ status }) => status), [200, 200]);
      third.setThread({ id: "t1", project: "newest", ranAt: clock.now });
      await until(async () => (await read()).workspaces[0]!.projects.some(({ id }) => id === "newest"));
      assert.equal((await read()).workspaces[0]!.address, third.url);
      await until(() => first.connected === 0 && second.connected === 0);
      await broam.stop();
      await until(() => third.connected === 0);
      broam = await start();
    } finally {
      await Promise.all([first.stop(), second.stop(), third.stop()]);
    }
  });

  test("the accounts that are left out are named", async () => {
    await join_(box);
    work(MONDAY + HOUR);
    xolotl.log.push({ at: MONDAY + 60, account: "claude-2", session: "z", price: 500 });
    xolotl.reads.push({ at: MONDAY + 60, account: "claude-2", provider: "claude", windows: [{ name: "7d", used: 90, resetsAt: MONDAY + WEEK, length: WEEK }] });
    xolotl.reads.sort((one, other) => one.at - other.at);
    await broam.look();
    const page = await read();
    assert.deepEqual(page["accounts-left-out"], [{ provider: { id: "claude", name: "Claude" }, accounts: 1 }]);
    assert.equal(page.division.pools[0]!.used, 1);
  });

  test("a refused join says why, and changes nothing", async () => {
    const other = await new T3CodeStandIn("old-build-box").start();
    const refused = async (server: T3CodeStandIn, changed: Record<string, unknown>): Promise<{ readonly status: number; readonly error: { readonly code: string; readonly message: string; readonly tried?: unknown } }> => {
      const { status, body } = await ask<{ error: { code: string; message: string } }>("/v1/workspaces", joining(server, changed));
      return { status, error: body.error };
    };
    try {
      await join_(other);
      // Its server says a little later which coding agents it has.
      await until(async () => (await read()).workspaces[0]!["coding-agents"].length > 0);
      const before = await read();
      assert.deepEqual(await refused(box, { "client-keys": [{ sha256: sha256("xol_nobody"), "coding-agents": ["claude-code", "codex"] }] }), { status: 403, error: { code: "unknown-client-key", message: "Xolotl does not know the key that Claude Code and Codex use here." } });
      const code = box.pairingCode();
      const taken = await refused(box, { "pairing-code": code });
      assert.deepEqual([taken.status, taken.error.code], [409, "client-key-taken"]);
      assert.match(taken.error.message, /agents\/build-box already belongs to the server "old-build-box"/u);
      assert.ok(box.pairingCodes.has(code), "the code was not used");
      const free = { "client-keys": [{ sha256: sha256("xol_other"), "coding-agents": ["codex"] }] };
      assert.deepEqual(await refused(box, { ...free, addresses: ["http://127.0.0.1:9", other.url] }), { status: 422, error: { code: "server-unreachable", message: "Broam cannot reach this T3 Code server.", tried: [{ address: "http://127.0.0.1:9", result: "No answer" }, { address: other.url, result: "Another server answers there" }] } });
      assert.equal((await refused(box, { ...free, "pairing-code": "WRONG" })).error.code, "pairing-refused");
      xolotl.isSilent = true;
      assert.deepEqual([(await refused(box, free)).status, (await refused(box, free)).error.code], [503, "xolotl-unreachable"]);
      xolotl.isSilent = false;
      assert.deepEqual((await ask("/v1/workspaces", { server: 1 })).status, 400);
      assert.deepEqual({ ...(await read()), at: "" }, { ...before, at: "" });
    } finally {
      await other.stop();
    }
  });

  test("a call is taken at the bare address too, and none that Kiroshi did not sign for a person", async () => {
    assert.ok("result" in (await people(kiroshi.signed("overview"), "/")));
    const signed = kiroshi.signed("overview");
    assert.equal(refusedCode(await people({ ...signed, headers: { "content-type": "application/json" } })), "unknown-kiroshi");
    assert.equal(refusedCode(await people({ ...signed, body: signed.body.replace("Ana", "Bob") })), "unknown-kiroshi");
    assert.equal(refusedCode(await people(kiroshi.signed("shares.save"))), "invalid-call");
    assert.equal(refusedCode(await people(kiroshi.signed("constructor"))), "invalid-call");
    assert.equal((await fetch(`${broam.url}/`)).status, 404);
    assert.equal(await (await fetch(`${broam.url}/healthz`)).text(), "ok");
    const proxied = await people(kiroshi.signed("overview"), "/", { "x-forwarded-proto": "https", "x-forwarded-host": "broam.example.com" });
    assert.ok("result" in proxied);
    assert.equal(proxied.result["join-command"], "npx @wyrd-company/broam-hook setup https://broam.example.com");
  });

  test("Antigravity's limits come from the workspaces, and are asked for again", async () => {
    box.limits = { readAt: MONDAY, windows: [{ id: "gemini-weekly", minutes: 7 * 24 * 60, used: 15, resetsAt: MONDAY + 3 * DAY }, { id: "3p-weekly", minutes: 7 * 24 * 60, used: 0 }] };
    await join_(box);
    await until(async () => (await broam.look(), (await read()).division.pools.length === 2));
    const [others, gemini] = (await read()).division.pools;
    assert.deepEqual([gemini!.name, gemini!.used, gemini!["before-measuring"], gemini!["resets-at"]], ["Gemini", 15, 15, "2027-03-04T09:00:00Z"]);
    assert.deepEqual([others!.name, others!.used, others!["began-at"], others!["even-pace"], others!.forecast], ["Antigravity, other models", 0, null, null, null]);
    const asked = box.limitsAsked;
    await broam.look();
    assert.equal(box.limitsAsked, asked + 1);
  });

  test("a server that stops answering is named with the time, and its work goes on being measured", async () => {
    await join_(box);
    await broam.look();
    await box.stop();
    const since = (clock.now += MINUTE);
    await broam.look();
    assert.equal((await read()).workspaces[0]!["unreachable-since"], new Date(since * 1000).toISOString().replace(".000", ""));
    assert.ok(said.some((line) => line.startsWith("✗ Workspaces build-box at ")));
    await box.start();
    // On a busy machine a connection from before can seem to be there for a little longer.
    await until(async () => (await broam.look(), (await read()).workspaces[0]!["unreachable-since"] === null));
  });

  test("it says what it reached and what it did not, and goes on trying", async () => {
    await broam.stop();
    said.length = 0;
    readClaude(34);
    clock.now += 1;
    xolotl.keys.set(xolotl.key, "broam/broam");
    kiroshi.isSilent = true;
    broam = await start({ runs: true });
    await until(() => said.length >= 5);
    assert.deepEqual(said.toSorted(), [
      "- Events off, because nats is not set",
      "- Workspaces none has joined. In each one, run:\nnpx @wyrd-company/broam-hook setup <Broam's address>",
      `✓ Limits Claude: 5-hour limit 12%, week 34%`,
      `✓ Xolotl ${xolotl.url}, with the key broam/broam`,
      `✗ Kiroshi ${kiroshi.url} does not answer.\nNobody can change a budget until it does.\nTrying again every 5 seconds.`,
    ].toSorted());
    kiroshi.isSilent = false;
  });

  test("warns in Xolotl's startup line when Xolotl is older than 0.9.5", async () => {
    await broam.stop();
    said.length = 0;
    readClaude(34);
    clock.now += 1;
    xolotl.keys.set(xolotl.key, "broam/broam");
    xolotl.holds.legacy = true;
    broam = await start({ runs: true });
    await until(() => said.some((line) => line.startsWith("✓ Xolotl ")));
    assert.ok(said.includes(`✓ Xolotl ${xolotl.url}, with the key broam/broam (older than 0.9.5; upgrade to 0.9.5 so holds do not compare clocks)`), said.join("\n"));
    xolotl.holds.legacy = false;
  });

  test("a store of a preview, of a newer version or of something else stops it, and says what to do", async () => {
    const data = join(folder, "data-of-another");
    writeFileSync(join(folder, "config.yml"), readFileSync(join(folder, "config.yml"), "utf8").replace("state-dir: data", "state-dir: data-of-another"));
    /** Starts Broam on a folder in which one file of its own was changed, and the other is not there. */
    const refusal = async (name: "broam.db" | "turns.db", sql: string): Promise<string> => {
      rmSync(data, { recursive: true, force: true });
      (name === "broam.db" ? new Store(data) : new TurnStore(data)).close();
      const other = new DatabaseSync(join(data, name));
      other.exec(sql);
      other.close();
      const before = readFileSync(join(data, name));
      const error: unknown = await start().then(() => null, (failed: unknown) => failed);
      assert.ok(error instanceof ConfigurationError);
      assert.deepEqual([readdirSync(data), readFileSync(join(data, name))], [[name], before], "the other file is not made beside one that is refused");
      return error.message;
    };
    for (const name of ["broam.db", "turns.db"] as const) {
      // Whoever moves one file away and not the other is refused again, so it names both.
      const preview = await refusal(name, "PRAGMA application_id = 0; PRAGMA user_version = 813616196");
      assert.ok(preview.startsWith(`state-dir: ${data} is from a preview of Broam, and no released version takes it over.`), preview);
      assert.match(preview, /^Move both of them away, broam\.db and turns\.db, .*or name another folder\.$/mu);
      assert.match(preview, /stay behind.*budgets.*every workspace has to run the setup command once more/u);
      assert.ok((await refusal(name, "PRAGMA user_version = 1000")).startsWith(`state-dir: ${join(data, name)} was made by a newer version of Broam. Broam left it as it is.\nStart that version again, or a later one.`));
      assert.ok((await refusal(name, "PRAGMA application_id = 0")).startsWith(`state-dir: ${join(data, name)} is no file of Broam, or it is damaged. Broam left it as it is.\nMove that file away, or name another folder.`));
    }
  });

  test("an empty secret stops it, and says which and where", async () => {
    await broam.stop();
    writeFileSync(join(folder, "key"), "");
    await assert.rejects(start(), new RegExp(`config\\.yml, xolotl\\.key:\\n${folder}/key is empty\\.`, "u"));
    writeFileSync(join(folder, "key"), xolotl.key);
    broam = await start();
    await assert.rejects(start(), /state-dir: another Broam uses /u);
  });
});
