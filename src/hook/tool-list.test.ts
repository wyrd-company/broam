import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, suite, test } from "node:test";

import { T3CodeStandIn } from "../../tests/stand-ins/t3code.ts";
import { addTools, foundIn, openToolList, removeTools } from "./tool-list.ts";

const FOLDER = "/usr/local/lib/broam";
const HOOK = `${FOLDER}/broam-hook-0123456789abcdef.mjs`;
const LAUNCHER = `${FOLDER}/broam-tools.sh`;
const OWN = new Set([FOLDER]);

suite("T3 Code's own list of servers for agents", () => {
  test("an entry is ours only when it is what setup writes, in either form that T3 Code takes", () => {
    const now = { type: "stdio", command: "/bin/sh", args: [LAUNCHER], env: [] };
    assert.deepEqual(foundIn({ enabled: true, transport: now }, OWN), { kind: "ours", enabled: true, file: LAUNCHER });
    assert.deepEqual(foundIn({ command: "/bin/sh", args: [LAUNCHER], enabled: false }, OWN), { kind: "ours", enabled: false, file: LAUNCHER });
    // What 0.1.0 and 0.1.1 wrote.
    const stdio = { type: "stdio", command: "/usr/bin/node", args: [HOOK, "mcp"], env: [] };
    const ours = { kind: "ours", enabled: true, file: HOOK };
    assert.deepEqual(foundIn(undefined, OWN), { kind: "none" });
    assert.deepEqual(foundIn({ enabled: true, transport: stdio }, OWN), ours);
    assert.deepEqual(foundIn({ transport: { ...stdio, command: "/opt/node/bin/node" } }, OWN), ours);
    assert.deepEqual(foundIn({ enabled: false, transport: stdio }, OWN), { ...ours, enabled: false });
    assert.deepEqual(foundIn({ command: "/usr/bin/node", args: [HOOK, "mcp"] }, OWN), ours);
    const others: unknown[] = [
      { transport: { ...now, command: "/usr/bin/node" } },
      { transport: { ...now, args: [LAUNCHER, "mcp"] } },
      { transport: { ...now, args: ["/home/ana/broam-tools.sh"] } },
      { transport: { ...now, args: [HOOK] } },
      "broam",
      { transport: { type: "http", url: "https://broam.example.com" } },
      { transport: { ...stdio, env: [{ name: "A", value: "b" }] } },
      { transport: { ...stdio, args: [HOOK, "mcp", "--verbose"] } },
      { transport: { ...stdio, args: [HOOK, "begin"] } },
      { transport: { ...stdio, args: ["/home/ana/broam-hook-0123456789abcdef.mjs", "mcp"] } },
      { transport: { ...stdio, args: [`${FOLDER}/broam-hook.mjs`, "mcp"] } },
      { transport: { ...stdio, command: "sh" } },
      { transport: stdio, eager: true },
      { command: "/usr/bin/node", args: [HOOK, "mcp"], url: "https://example.com" },
    ];
    for (const other of others) assert.deepEqual(foundIn(other, OWN), { kind: "other" }, JSON.stringify(other));
  });
});

suite("the list of a T3 Code that runs", () => {
  let folder: string;
  let box: T3CodeStandIn;
  let environment: Record<string, string>;
  const TOKEN = "a-session-of-its-own";
  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "broam-tool-list-"));
    box = new T3CodeStandIn("build-box");
    await box.start();
    environment = { PATH: `${folder}:${process.env["PATH"]}` };
    // It gives out the session as `t3` does, and writes down how it was called.
    t3(`echo '{"sessionId": "session-1", "token": "${TOKEN}", "scopes": []}'`);
    box.sessions.add(TOKEN);
  });
  afterEach(async () => {
    await box.stop();
    rmSync(folder, { recursive: true, force: true });
  });
  const t3 = (body: string): void => writeFileSync(join(folder, "t3"), `#!/bin/sh\necho "$@" >> ${join(folder, "calls")}\n${body}\n`, { mode: 0o755 });
  const calls = (): string[] => readFileSync(join(folder, "calls"), "utf8").trim().split("\n");
  const open = () => openToolList({ baseDir: "/home/ana/.t3", origin: box.url }, environment);

  test("changes the one server with a session of its own, and ends that", async () => {
    const linear = { enabled: true, transport: { type: "http", url: "https://mcp.example.com", headers: [] } };
    box.settings = { mcpServers: { linear } };
    const list = await open();
    assert.equal(await addTools(list, LAUNCHER, OWN), "added");
    const broam = { enabled: true, transport: { type: "stdio", command: "/bin/sh", args: [LAUNCHER], env: [] } };
    assert.deepEqual(box.settings, { mcpServers: { linear, broam } });
    assert.equal(await addTools(list, LAUNCHER, OWN), "there");
    assert.equal(await removeTools(list, OWN), true);
    assert.equal(await removeTools(list, OWN), false);
    await list.close();
    assert.deepEqual([box.settings, box.patches], [{ mcpServers: { linear } }, [{ mcpServers: { broam } }, { mcpServers: { broam: null } }]]);
    assert.deepEqual(calls(), [
      "auth session issue --scope orchestration:read --scope providers:manage --ttl 5m --label Broam setup --json --base-dir /home/ana/.t3",
      "auth session revoke session-1 --base-dir /home/ana/.t3",
    ]);
  });

  test("replaces the entry of an earlier version once, and leaves one that is switched off so", async () => {
    const earlier = { enabled: true, transport: { type: "stdio", command: "/usr/bin/node", args: [HOOK, "mcp"], env: [] } };
    for (const [enabled, outcomes] of [[true, ["changed", "there"]], [false, ["off", "off"]]] as const) {
      box.settings = { mcpServers: { broam: { ...earlier, enabled } } };
      box.patches.splice(0);
      const list = await open();
      assert.deepEqual([await addTools(list, LAUNCHER, OWN), await addTools(list, LAUNCHER, OWN)], outcomes);
      await list.close();
      const broam = { enabled, transport: { type: "stdio", command: "/bin/sh", args: [LAUNCHER], env: [] } };
      assert.deepEqual([box.settings, box.patches], [{ mcpServers: { broam } }, [{ mcpServers: { broam } }]]);
    }
  });

  test("names the threads whose coding agent has work in the background, and none for what T3 Code does itself", async () => {
    const claude = { instance: "claudeAgent", model: "claude-opus-5" };
    box.threads.set("thread-1", { id: "thread-1", title: "Fix checkout", model: claude, ranAt: 1, background: ["b1f2"] });
    box.threads.set("thread-2", { id: "thread-2", title: "Idle", model: claude, ranAt: 1 });
    box.threads.set("thread-3", { id: "thread-3", title: "Another agent's", model: { instance: "codex", model: "gpt-6" }, ranAt: 1, background: ["b1f3"] });
    box.threads.set("thread-4", { id: "thread-4", title: "Waits for others", model: claude, ranAt: 1, background: ["pull-request-watch:github.com/a/b/1", "node:delegated-task:command:1"] });
    const list = await open();
    assert.deepEqual(await list.busyThreads(new Set(["claudeAgent"])), ["Fix checkout"]);
    await list.close();
  });

  test("says why T3 Code does not do it, without the session's token", async () => {
    const list = await open();
    box.refusesPatch = `Not allowed for ${TOKEN}`;
    await assert.rejects(addTools(list, LAUNCHER, OWN), (error: Error) => /Not allowed for …/u.test(error.message) && !error.message.includes(TOKEN));
    await list.close();
    box.settings = {};
    const older = await open();
    assert.equal(await addTools(older, LAUNCHER, OWN), "no-list");
    await older.close();
    t3("exit 1");
    await assert.rejects(open(), { message: "`t3 auth session issue` failed." });
    t3("echo '{}'");
    await assert.rejects(open(), { message: "`t3 auth session issue` gave no session." });
  });
});
