import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, suite, test } from "node:test";

import { T3CodeStandIn } from "../../tests/stand-ins/t3code.ts";
import { until } from "../../tests/until.ts";
import { WEEK } from "../pools/types.ts";
import { Store, type LimitReading, type Project, type Thread } from "../store/store.ts";
import { sessionDigest } from "./sessions.ts";
import { describe, displayModelName, pair, T3Code, type Followed } from "./t3code.ts";

/** The first ten characters of the SHA-256 of the address that the stand-in is signed in with. */
const ACCOUNT = `antigravity-${createHash("sha256").update("ana@example.com").digest("hex").slice(0, 10)}`;
const AT = Date.UTC(2027, 2, 1, 9) / 1000;

suite("a T3 Code server", () => {
  const server = new T3CodeStandIn();
  const store = new Store(null);
  const seen = { projects: new Map<string, Project>(), threads: new Map<string, Thread>(), limits: [] as LimitReading[] };
  const stop = new AbortController();
  let client: T3Code;

  before(async () => {
    await server.start();
    server.projects.set("shop", "Shop");
    server.threads.set("t1", { id: "t1", project: "shop", title: "Address form", group: { id: "g-checkout", name: "Checkout" }, ranAt: AT, conversations: [{ driver: "claudeAgent", id: "conversation-1" }, { driver: "codex", id: "conversation-2" }, { driver: "cursor", id: "conversation-3" }] });
    const session = (await pair(server.url, server.pairingCode())) ?? assert.fail("the code was refused");
    store.join({ workspace: server.id, name: server.name, address: server.url, clients: ["agents/box"], token: "digest", session }, AT);
    client = new T3Code(store, server.id, server.url);
    void client.follow(({ projects = [], threads = [], antigravity }: Followed) => {
      for (const project of projects) seen.projects.set(project.id, project);
      for (const thread of threads) seen.threads.set(thread.id, thread);
      seen.limits.push(...(antigravity?.limits ?? []));
    }, (error) => void error, stop.signal);
  });
  after(async () => {
    stop.abort();
    await client.close();
    await server.stop();
  });

  test("says which one it is, and takes a pairing code once", async () => {
    assert.deepEqual(await describe(server.url), { id: server.id, name: "build-box" });
    assert.equal(await describe("http://127.0.0.1:9"), null);
    const code = server.pairingCode();
    assert.match((await pair(server.url, code))!, /"dpopKey"/u);
    assert.equal(await pair(server.url, code), null);
  });

  test("gives its projects and threads, and each change", async () => {
    await until(() => seen.threads.has("t1"));
    assert.deepEqual([...seen.projects.values()], [{ workspace: server.id, id: "shop", name: "Shop" }]);
    assert.deepEqual(seen.threads.get("t1"), { workspace: server.id, id: "t1", project: "shop", title: "Address form", parent: null, group: { id: "g-checkout", name: "Checkout" }, latestRun: `run-t1-${AT}`, latestRunAt: AT, model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    server.setThread({ id: "t2", project: "shop", parent: "t1", ranAt: AT + 60 });
    await until(() => seen.threads.has("t2"));
    assert.equal(seen.threads.get("t2")!.parent, "t1");
  });

  test("gives the sessions of a thread's conversations, for the coding agents that Broam measures", async () => {
    assert.deepEqual(await client.sessionsOf("t1"), [sessionDigest("claude-code", "conversation-1"), sessionDigest("codex", "conversation-2")]);
  });

  test("gives Antigravity's limits as it reads them, and reads them again when it is asked", async () => {
    server.setLimits({ readAt: AT, windows: [{ id: "gemini-weekly", minutes: 7 * 24 * 60, used: 15.5, resetsAt: AT + WEEK }, { id: "3p-weekly", minutes: 7 * 24 * 60, used: 0 }] });
    await until(() => seen.limits.length === 2);
    assert.deepEqual(seen.limits, [
      { provider: "antigravity", account: ACCOUNT, window: "gemini-weekly", length: WEEK, at: AT, used: 15.5, resetsAt: AT + WEEK },
      { provider: "antigravity", account: ACCOUNT, window: "3p-weekly", length: WEEK, at: AT, used: 0, resetsAt: null },
    ]);
    await client.refreshLimits();
    assert.equal(server.limitsAsked, 1);
  });

  test("exposes enabled provider instances with their model display names and defaults, and dispatches with modelSelection", async () => {
    await until(() => client.instances.length === 3);
    const claude = client.instances.find(({ instance }) => instance === "claudeAgent")!;
    assert.equal(claude.name, "Claude");
    assert.equal(claude.isAvailable, true);
    assert.equal(claude.defaultModel?.slug, "claude-opus-5-6");
    assert.equal(claude.defaultModel?.name, "Opus 5.6");
    assert.equal(displayModelName({ name: "OpenAI: GPT-6.2 Sol", subProvider: "OpenAI" }), "GPT-6.2 Sol");
    assert.equal(displayModelName({ name: "Claude Opus 5.6", shortName: "Opus 5.6" }), "Opus 5.6");

    const dispatched: unknown[] = [];
    server.onDispatch = (sent) => (dispatched.push(sent), null);
    const { refused } = await client.goOn({ thread: "t1", command: "cmd-1", message: "msg-1", text: "Continue.", continues: "run-1", model: { instance: "codex", model: "gpt-6.2-sol" } }, AbortSignal.timeout(5000));
    assert.equal(refused, null);
    assert.deepEqual((dispatched[0] as { modelSelection?: unknown }).modelSelection, { instanceId: "codex", model: "gpt-6.2-sol" });
  });

  test("extracts and bounds assistant replies on runs from bounded thread projections", async () => {
    server.setThread({
      id: "t-reply",
      project: "shop",
      runs: [
        { id: "r-plain", status: "completed", askedAt: AT * 1000, startedAt: AT * 1000, endedAt: AT * 1000 + 100, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "c1", message: "m1" },
        { id: "r-ask", status: "completed", askedAt: AT * 1000 + 200, startedAt: AT * 1000 + 200, endedAt: AT * 1000 + 300, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "c1", message: "m2", reply: "3-5 requests: finish the patch" },
        { id: "r-tools", status: "failed", askedAt: AT * 1000 + 400, startedAt: AT * 1000 + 400, endedAt: AT * 1000 + 500, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversation: "c1", message: "m3", hasWorked: true, usedTools: true, reply: "2-3 requests: used tools" },
      ],
    });
    const read = await client.read("t-reply", AbortSignal.timeout(5000));
    assert.equal(read?.run("r-plain")?.reply, null);
    assert.equal(read?.run("r-plain")?.usedTools, false, "T3 Code's own Workspace ready setup item does not count as tool use");
    assert.equal(read?.run("r-ask")?.reply, "3-5 requests: finish the patch");
    assert.equal(read?.run("r-ask")?.usedTools, false);
    assert.equal(read?.run("r-tools")?.usedTools, true);
  });

  test("is followed again after it was away, and says when it no longer takes the session", async () => {
    assert.equal(await client.check(), "there");
    await server.stop();
    assert.equal(await client.check(), "silent");
    server.threads.set("t3", { id: "t3", project: "shop", ranAt: AT + 120 });
    await server.start();
    await until(() => seen.threads.has("t3"), 10_000);
    assert.equal(await client.check(), "there");
    server.sessions.clear();
    assert.equal(await client.check(), "refused");
  });
});
