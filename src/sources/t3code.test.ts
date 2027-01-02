import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, suite, test } from "node:test";

import { T3CodeStandIn } from "../../tests/stand-ins/t3code.ts";
import { until } from "../../tests/until.ts";
import { WEEK } from "../pools/types.ts";
import { Store, type LimitReading, type Project, type Thread } from "../store/store.ts";
import type { ThreadSeen } from "../turns/types.ts";
import { sessionDigest } from "./sessions.ts";
import { describe, displayModelName, pair, T3Code, type Followed } from "./t3code.ts";

/** The first ten characters of the SHA-256 of the address that the stand-in is signed in with. */
const ACCOUNT = `antigravity-${createHash("sha256").update("ana@example.com").digest("hex").slice(0, 10)}`;
const AT = Date.UTC(2027, 2, 1, 9) / 1000;

suite("a T3 Code server", () => {
  const server = new T3CodeStandIn();
  const store = new Store(null);
  const seen = { projects: new Map<string, Project>(), threads: new Map<string, Thread>(), shells: new Map<string, ThreadSeen>(), limits: [] as LimitReading[], providers: 0 };
  const stop = new AbortController();
  let client: T3Code;

  before(async () => {
    await server.start();
    server.projects.set("shop", "Shop");
    server.threads.set("t1", { id: "t1", project: "shop", title: "Address form", group: { id: "g-checkout", name: "Checkout" }, ranAt: AT, conversations: [{ driver: "claudeAgent", id: "conversation-1" }, { driver: "codex", id: "conversation-2" }, { driver: "cursor", id: "conversation-3" }] });
    const session = (await pair(server.url, server.pairingCode())) ?? assert.fail("the code was refused");
    store.join({ workspace: server.id, name: server.name, address: server.url, clients: ["agents/box"], token: "digest", session }, AT);
    client = new T3Code(store, server.id, server.url);
    void client.follow(({ projects = [], threads = [], seen: shells = [], antigravity, providers }: Followed) => {
      if (providers) seen.providers++;
      for (const project of projects) seen.projects.set(project.id, project);
      for (const thread of threads) seen.threads.set(thread.id, thread);
      for (const shell of shells) seen.shells.set(shell.id, shell);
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
    assert.deepEqual([...seen.projects.values()], [{ workspace: server.id, id: "shop", name: "Shop", repo: "shop" }]);
    assert.deepEqual(seen.threads.get("t1"), { workspace: server.id, id: "t1", project: "shop", title: "Address form", parent: null, group: { id: "g-checkout", name: "Checkout" }, latestRun: `run-t1-${AT}`, latestRunAt: AT, model: { instance: "claudeAgent", model: "claude-opus-5-6" } });
    server.setThread({ id: "t2", project: "shop", parent: "t1", ranAt: AT + 60 });
    await until(() => seen.threads.has("t2"));
    assert.equal(seen.threads.get("t2")!.parent, "t1");
  });

  test("gives the sessions of a thread's conversations, for the coding agents that Broam measures", async () => {
    assert.deepEqual((await client.lookInto("t1")).sessions, [sessionDigest("claude-code", "conversation-1"), sessionDigest("codex", "conversation-2")]);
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

  test("says that the provider instances changed only when something is new in what is kept of them, and once more on each connection", async () => {
    // The limits of Antigravity come with every report, so they say that one has arrived.
    const pushed = async (): Promise<void> => {
      const before = seen.limits.length;
      server.pushProviders();
      await until(() => seen.limits.length > before);
    };
    await pushed();
    const before = seen.providers;
    await pushed();
    assert.equal(seen.providers, before);
    server.providerOverrides.set("codex", { status: "error" });
    // What was asked for in between is as new to whoever follows.
    assert.equal(await client.askAgain("codex"), true);
    assert.equal(seen.providers, before);
    await pushed();
    assert.equal(seen.providers, before + 1);
    server.disconnect();
    await until(() => seen.providers === before + 2, 10_000);
    server.providerOverrides.delete("codex");
    await pushed();
    assert.equal(seen.providers, before + 3);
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

  test("classifies every T3 Code run status explicitly across read() and follow() (named final states only, queued separate, unknown not final)", async () => {
    const model = { instance: "claudeAgent", model: "claude-opus-5-6" };
    const askedAt = AT * 1000;
    const startedAt = AT * 1000 + 50;
    const endedAt = AT * 1000 + 150;
    const cases: readonly {
      readonly name: string;
      readonly status: string;
      readonly started: boolean;
      readonly ended: boolean;
      readonly isActive: boolean;
      readonly isQueued: boolean;
      readonly isOver: boolean;
      readonly isFailed: boolean;
      readonly isStopped: boolean;
      readonly inLast: boolean;
      readonly shellLatestNull: boolean;
    }[] = [
      { name: "queued", status: "queued", started: false, ended: false, isActive: false, isQueued: true, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: true },
      { name: "preparing-unbegun", status: "preparing", started: false, ended: false, isActive: true, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "preparing-begun", status: "preparing", started: true, ended: false, isActive: true, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "starting-unbegun", status: "starting", started: false, ended: false, isActive: true, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "starting-begun", status: "starting", started: true, ended: false, isActive: true, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "running", status: "running", started: true, ended: false, isActive: true, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "waiting", status: "waiting", started: true, ended: false, isActive: true, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "completed-begun", status: "completed", started: true, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: false, inLast: true, shellLatestNull: false },
      { name: "completed-unbegun", status: "completed", started: false, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "failed-begun", status: "failed", started: true, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: true, isStopped: false, inLast: true, shellLatestNull: false },
      { name: "failed-unbegun", status: "failed", started: false, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: true, isStopped: false, inLast: true, shellLatestNull: false },
      { name: "interrupted-begun", status: "interrupted", started: true, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: true, inLast: true, shellLatestNull: false },
      { name: "interrupted-unbegun", status: "interrupted", started: false, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: true, inLast: false, shellLatestNull: false },
      { name: "cancelled-begun", status: "cancelled", started: true, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: true, inLast: true, shellLatestNull: false },
      { name: "cancelled-unbegun", status: "cancelled", started: false, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: true, inLast: false, shellLatestNull: false },
      { name: "rolled_back-begun", status: "rolled_back", started: true, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: true, inLast: true, shellLatestNull: false },
      { name: "rolled_back-unbegun", status: "rolled_back", started: false, ended: true, isActive: false, isQueued: false, isOver: true, isFailed: false, isStopped: true, inLast: false, shellLatestNull: false },
      { name: "unknown-unbegun", status: "paused_custom", started: false, ended: false, isActive: false, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
      { name: "unknown-begun", status: "paused_custom", started: true, ended: false, isActive: false, isQueued: false, isOver: false, isFailed: false, isStopped: false, inLast: false, shellLatestNull: false },
    ];

    for (const row of cases) {
      const tid = `t-state-${row.name}`;
      const rid = `r-state-${row.name}`;
      server.setThread({
        id: tid,
        project: "shop",
        runs: [{ id: rid, status: row.status, askedAt, startedAt: row.started ? startedAt : null, endedAt: row.ended ? endedAt : null, model, conversation: "c1", message: `m-${row.name}` }],
      });
      await until(() => seen.shells.has(tid));
      const read = (await client.read(tid, AbortSignal.timeout(5000)))!;
      const run = read.run(rid)!;
      assert.equal(run.hasBegun, row.started, `${row.name}: read.hasBegun`);
      assert.equal(run.isQueued, row.isQueued, `${row.name}: read.isQueued`);
      assert.equal(run.isOver, row.isOver, `${row.name}: read.isOver`);
      assert.equal(run.isFailed, row.isFailed, `${row.name}: read.isFailed`);
      assert.equal(run.isStopped, row.isStopped, `${row.name}: read.isStopped`);
      assert.equal(run.endedAt !== null, row.isOver, `${row.name}: read.endedAt present iff final`);
      assert.equal(read.present?.id ?? null, row.isActive ? rid : null, `${row.name}: read.present`);
      assert.equal(read.last?.id ?? null, row.inLast ? rid : null, `${row.name}: read.last`);

      const shell = seen.shells.get(tid)!;
      assert.equal(shell.active, row.isActive ? rid : null, `${row.name}: shell.active`);
      if (row.shellLatestNull) {
        assert.equal(shell.latest, null, `${row.name}: shell.latest is null`);
      } else {
        assert.equal(shell.latest?.id, rid, `${row.name}: shell.latest.id`);
        assert.equal(shell.latest?.hasBegun, row.started, `${row.name}: shell.latest.hasBegun`);
        assert.equal(shell.latest?.isOver, row.isOver, `${row.name}: shell.latest.isOver`);
        assert.equal(shell.latest?.isFailed, row.isFailed, `${row.name}: shell.latest.isFailed`);
        assert.equal(shell.latest?.isStopped, row.isStopped, `${row.name}: shell.latest.isStopped`);
        assert.equal(shell.latest?.endedAt !== null, row.isOver, `${row.name}: shell.latest.endedAt present iff final`);
      }
    }

    // Idle thread (no runs): shell has active: null and latest: null; archived thread is still readable via read().
    server.setThread({ id: "t-state-idle", project: "shop", runs: [] });
    await until(() => seen.shells.has("t-state-idle"));
    assert.equal(seen.shells.get("t-state-idle")!.active, null);
    assert.equal(seen.shells.get("t-state-idle")!.latest, null);

    server.setThread({
      id: "t-state-archived",
      project: "shop",
      isArchived: true,
      runs: [{ id: "r-arch", status: "running", askedAt, startedAt, endedAt: null, model, conversation: "c1", message: "m-arch" }],
    });
    await until(() => seen.shells.has("t-state-archived"));
    const archShell = seen.shells.get("t-state-archived")!;
    assert.equal(archShell.isGone, true);
    assert.equal(archShell.isDeleted, false);
    const archRead = (await client.read("t-state-archived", AbortSignal.timeout(5000)))!;
    assert.equal(archRead.isGone, true);
    assert.equal(archRead.isDeleted, false);
    assert.equal(archRead.run("r-arch")?.isOver, false);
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

  test("retries HTTP reads once on a lost connection, keeps the deadline, and never repeats pairing writes", async () => {
    const dedicated = new T3CodeStandIn();
    const localStore = new Store(null);
    await dedicated.start();
    dedicated.projects.set("shop", "Shop");
    dedicated.threads.set("t1", { id: "t1", project: "shop", title: "Retry thread", ranAt: AT, conversations: [{ driver: "claudeAgent", id: "conv-1" }] });
    const session = (await pair(dedicated.url, dedicated.pairingCode())) ?? assert.fail("pairing refused");
    localStore.join({ workspace: dedicated.id, name: dedicated.name, address: dedicated.url, clients: ["agents/box"], token: "digest", session }, AT);
    const t3 = new T3Code(localStore, dedicated.id, dedicated.url);
    try {
      // 1. Single lost connection on read() recovers on retry.
      let readHits = 0;
      dedicated.onHttp = (req) => {
        if (req.url === "/api/orchestration/threads/t1/bounded") {
          readHits++;
          if (readHits === 1) {
            req.socket.resetAndDestroy();
            return true;
          }
        }
        return false;
      };
      assert.equal((await t3.read("t1", AbortSignal.timeout(5000)))?.thread.id, "t1");
      assert.equal(readHits, 2);

      // 2. Two lost connections in a row fail after 2 attempts.
      let doubleHits = 0;
      dedicated.onHttp = (req) => {
        doubleHits++;
        req.socket.resetAndDestroy();
        return true;
      };
      await assert.rejects(t3.read("t1", AbortSignal.timeout(5000)));
      assert.equal(doubleHits, 2);

      // 3. Deadline is kept across the first attempt and its retry.
      let deadlineHits = 0;
      dedicated.onHttp = async (req) => {
        deadlineHits++;
        if (deadlineHits === 1) {
          await new Promise((r) => setTimeout(r, 120));
          req.socket.resetAndDestroy();
          return true;
        }
        await new Promise((r) => setTimeout(r, 300));
        return false;
      };
      const began = performance.now();
      await assert.rejects(t3.read("t1", AbortSignal.timeout(200)));
      const elapsed = performance.now() - began;
      assert.equal(deadlineHits, 2);
      assert.ok(elapsed < 320, `expected shared 200ms deadline, took ${Math.round(elapsed)}ms`);

      // 4. Write (POST /oauth/token in pair) is never repeated on a lost connection.
      const code = dedicated.pairingCode();
      let pairHits = 0;
      dedicated.onHttp = (req) => {
        if (req.url === "/oauth/token") {
          pairHits++;
          req.socket.resetAndDestroy();
          return true;
        }
        return false;
      };
      await assert.rejects(pair(dedicated.url, code));
      assert.equal(pairHits, 1, "POST /oauth/token must never be retried");
    } finally {
      await t3.close();
      await dedicated.stop();
      localStore.close();
    }
  });

  test("lost renewal response sends no second POST /oauth/token, keeps the read deadline, and retries only the GET after renewal", async () => {
    const makeDueClient = async (): Promise<{
      readonly dedicated: T3CodeStandIn;
      readonly localStore: Store;
      readonly t3: T3Code;
      readonly stop: () => Promise<void>;
    }> => {
      const dedicated = new T3CodeStandIn();
      const localStore = new Store(null);
      await dedicated.start();
      dedicated.projects.set("shop", "Shop");
      dedicated.threads.set("t1", { id: "t1", project: "shop", title: "Renew thread", ranAt: AT, conversations: [{ driver: "claudeAgent", id: "conv-1" }] });
      // Issue a session already inside t3code-lib's 60 s renewal window.
      dedicated.expiresIn = 1;
      const session = (await pair(dedicated.url, dedicated.pairingCode())) ?? assert.fail("pairing refused");
      dedicated.expiresIn = 3600;
      localStore.join({ workspace: dedicated.id, name: dedicated.name, address: dedicated.url, clients: ["agents/box"], token: "digest", session }, AT);
      const t3 = new T3Code(localStore, dedicated.id, dedicated.url);
      return {
        dedicated,
        localStore,
        t3,
        stop: async () => {
          await t3.close();
          await dedicated.stop();
          localStore.close();
        },
      };
    };

    // 1. Lost renewal response after the server accepts the write: no second POST /oauth/token and zero GETs across read, sessionsOf, and check.
    for (const [label, run] of [
      ["read", async (t3: T3Code) => assert.rejects(t3.read("t1", AbortSignal.timeout(5000)))],
      ["lookInto", async (t3: T3Code) => assert.rejects(t3.lookInto("t1"))],
      ["check", async (t3: T3Code) => assert.equal(await t3.check(), "silent")],
    ] as const) {
      const env = await makeDueClient();
      try {
        let tokenPosts = 0;
        let readGets = 0;
        let tokenSocket: { resetAndDestroy(): void } | undefined;
        env.dedicated.onHttp = (req) => {
          if (req.url === "/oauth/token") {
            tokenPosts++;
            tokenSocket = req.socket;
          } else if (req.url?.startsWith("/api/orchestration/threads/") || req.url === "/api/auth/session") {
            readGets++;
          }
          return false;
        };
        env.dedicated.onRenew = () => {
          tokenSocket?.resetAndDestroy();
        };
        await run(env.t3);
        assert.equal(tokenPosts, 1, `${label}: lost renewal response must not send a second POST /oauth/token`);
        assert.equal(readGets, 0, `${label}: read GET must not run after lost renewal`);
      } finally {
        await env.stop();
      }
    }

    // 2. Delayed renewal reset honors the read's AbortSignal deadline and still sends only one POST /oauth/token.
    const slowEnv = await makeDueClient();
    try {
      let tokenPosts = 0;
      let readGets = 0;
      let tokenSocket: { resetAndDestroy(): void } | undefined;
      const renewDone = Promise.withResolvers<void>();
      slowEnv.dedicated.onHttp = (req) => {
        if (req.url === "/oauth/token") {
          tokenPosts++;
          tokenSocket = req.socket;
        } else if (req.url?.startsWith("/api/orchestration/threads/")) {
          readGets++;
        }
        return false;
      };
      slowEnv.dedicated.onRenew = async () => {
        await new Promise((r) => setTimeout(r, 180));
        tokenSocket?.resetAndDestroy();
        renewDone.resolve();
      };
      const began = performance.now();
      await assert.rejects(slowEnv.t3.read("t1", AbortSignal.timeout(100)));
      const elapsed = performance.now() - began;
      assert.ok(elapsed < 170, `expected read to abort at its 100 ms deadline, took ${Math.round(elapsed)} ms`);
      await renewDone.promise;
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(tokenPosts, 1, "delayed renewal must not retry POST /oauth/token");
      assert.equal(readGets, 0, "aborted read must not send snapshot GET");
    } finally {
      await slowEnv.stop();
    }

    // 3. Successful renewal followed by a lost GET retries only the GET once (1 POST /oauth/token, 2 GETs).
    const okEnv = await makeDueClient();
    try {
      let tokenPosts = 0;
      let snapshotGets = 0;
      okEnv.dedicated.onHttp = (req) => {
        if (req.url === "/oauth/token") tokenPosts++;
        if (req.url === "/api/orchestration/threads/t1/bounded") {
          snapshotGets++;
          if (snapshotGets === 1) {
            req.socket.resetAndDestroy();
            return true;
          }
        }
        return false;
      };
      assert.equal((await okEnv.t3.read("t1", AbortSignal.timeout(5000)))?.thread.id, "t1");
      assert.equal(tokenPosts, 1, "renewal should run once before the retried GET");
      assert.equal(snapshotGets, 2, "GET should still retry once after renewal succeeds");
    } finally {
      await okEnv.stop();
    }
  });
});
