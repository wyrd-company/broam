import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { antigravityProfileDir, discoverClientKeys, discoverInstances, parseCodexToml, type DiscoveredInstance } from "./discover.ts";
import { ANTIGRAVITY_GROUP, hasBroamAntigravityHook, hasBroamPromptAndStopHooks } from "./files.ts";
import { buildPrivilegedInvocation, checkAdminPath, chooseMachineNode, PRIVILEGED_APPLY_SCRIPT, runRemove, runSetup, type SystemBatch } from "./setup.ts";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

interface MockBroam {
  readonly url: string;
  readonly seenJoins: Record<string, unknown>[];
  readonly seenTurns: { readonly auth: string | undefined; readonly body: Record<string, unknown> }[];
  setJoinHandler: (fn: (body: Record<string, unknown>) => { readonly status: number; readonly body: unknown }) => void;
  setToken: (token: string) => void;
  close: () => Promise<void>;
}

async function startMockBroam(initialToken = "brm_test_workspace_token_1"): Promise<MockBroam> {
  const seenJoins: Record<string, unknown>[] = [];
  const seenTurns: { readonly auth: string | undefined; readonly body: Record<string, unknown> }[] = [];
  let token = initialToken;
  let joinHandler: (body: Record<string, unknown>) => { readonly status: number; readonly body: unknown } = (body) => {
    const keys = body["client-keys"] as { readonly sha256: string }[];
    return {
      status: 200,
      body: {
        token,
        address: (body["addresses"] as string[])[0] ?? "http://127.0.0.1:3773",
        workspace: { id: (body["server"] as { readonly id: string }).id, name: (body["server"] as { readonly name: string }).name },
        "client-keys": keys.map((k, idx) => ({ sha256: k.sha256, "client-id": `workspace-key-${idx + 1}` })),
        "broam-version": "0.1.0-test",
        "limits-set": false,
        held: true,
      },
    };
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      if (req.method === "POST" && req.url === "/v1/workspaces") {
        seenJoins.push(parsed);
        const reply = joinHandler(parsed);
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/turns") {
        seenTurns.push({ auth: req.headers["authorization"], body: parsed });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ action: "begin" }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { readonly port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    seenJoins,
    seenTurns,
    setJoinHandler: (fn) => {
      joinHandler = fn;
    },
    setToken: (next) => {
      token = next;
    },
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

describe("broam-hook setup and remove", () => {
  let root: string;
  let home: string;
  let systemRoot: string;
  let etcDir: string;
  let stateDir: string;
  let fakeHookSrc: string;
  let broam: MockBroam;
  const myUid = typeof process.getuid === "function" ? process.getuid() : 0;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "broam-setup-"));
    home = join(root, "home");
    systemRoot = join(root, "sysroot");
    etcDir = join(systemRoot, "etc");
    stateDir = join(home, ".t3", "userdata");
    mkdirSync(home, { recursive: true, mode: 0o755 });
    mkdirSync(systemRoot, { recursive: true, mode: 0o755 });
    mkdirSync(etcDir, { recursive: true, mode: 0o755 });
    mkdirSync(join(systemRoot, "usr", "local", "lib"), { recursive: true, mode: 0o755 });
    mkdirSync(stateDir, { recursive: true, mode: 0o755 });
    fakeHookSrc = join(root, "hook.mjs");
    writeFileSync(fakeHookSrc, "#!/usr/bin/env node\n// fake bundled hook\n", { mode: 0o755 });
    broam = await startMockBroam();
  });

  afterEach(async () => {
    await broam.close();
    rmSync(root, { recursive: true, force: true });
  });

  function setupWorkspaceFixtures(options: { readonly twoClaude?: boolean; readonly existingHooks?: boolean } = {}): {
    readonly claudeHome: string;
    readonly claudeWorkHome: string;
    readonly codexHome: string;
    readonly agyProfile: string;
  } {
    const claudeHome = join(home, ".claude");
    const claudeWorkHome = join(home, ".claude-work");
    const codexHome = join(home, ".codex");
    const agyProfile = antigravityProfileDir(stateDir, "antigravity");

    mkdirSync(claudeHome, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(agyProfile, "config"), { recursive: true });

    const claudeSettings: Record<string, unknown> = {
      env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/anthropic", ANTHROPIC_AUTH_TOKEN: "xol_secret_claude_key" },
    };
    if (options.existingHooks) {
      claudeSettings["hooks"] = {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo user-claude-hook" }] }],
      };
    }
    writeFileSync(join(claudeHome, "settings.json"), `${JSON.stringify(claudeSettings, null, 2)}\n`);

    writeFileSync(
      join(codexHome, "config.toml"),
      ['model_provider = "xolotl"', "", "[model_providers.xolotl]", 'base_url = "https://xolotl.example.com/openai"', 'env_key = "XOLOTL_CODEX_KEY"', ""].join("\n"),
    );

    const providerInstances: Record<string, unknown> = {
      claudeAgent: { driver: "claudeAgent", enabled: true },
      codex: { driver: "codex", enabled: true },
      antigravity: { driver: "antigravity", enabled: true },
    };
    if (options.twoClaude) {
      mkdirSync(claudeWorkHome, { recursive: true });
      writeFileSync(
        join(claudeWorkHome, "settings.json"),
        `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/anthropic", ANTHROPIC_AUTH_TOKEN: "xol_secret_claude_key" } }, null, 2)}\n`,
      );
      providerInstances["claude-work"] = {
        driver: "claudeAgent",
        displayName: "Claude Work",
        enabled: true,
        config: { homePath: claudeWorkHome },
      };
    }
    writeFileSync(join(stateDir, "settings.json"), `${JSON.stringify({ providerInstances }, null, 2)}\n`);

    return { claudeHome, claudeWorkHome, codexHome, agyProfile };
  }

  function makeDeps(overrides: Partial<Parameters<typeof runSetup>[1]> = {}, options: { readonly realTrial?: boolean } = {}): NonNullable<Parameters<typeof runSetup>[1]> {
    const out: string[] = [];
    const err: string[] = [];
    const env = {
      HOME: home,
      PATH: process.env["PATH"],
      XOLOTL_CODEX_KEY: "xol_secret_codex_key",
      HTTPS_PROXY: "http://x:xol_secret_agy_key@xolotl.example.com:8080",
      ...overrides.env,
    };
    const base: NonNullable<Parameters<typeof runSetup>[1]> = {
      home,
      env,
      systemRoot,
      adminUid: myUid,
      nodePath: process.execPath,
      hookSourceFile: fakeHookSrc,
      isRoot: true,
      isInteractive: false,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      discoverServer: async () => ({
        baseDir: join(home, ".t3"),
        stateDir,
        origin: "http://127.0.0.1:3773",
        host: "127.0.0.1",
        port: 3773,
        id: "env-test-1",
        name: "example-box",
        serverVersion: "0.1.18",
      }),
      discoverInstancesFn: (opts) => discoverInstances({ ...opts, hasCommand: () => true }),
      createPairingCode: () => "pair-code-once",
      ...(options.realTrial ? {} : { runTrialCommand: () => ({ ok: true, elapsedMs: 12 }) }),
      ...overrides,
    };
    return base;
  }

  test("never runs Node.js or Broam code under sudo; privileged script uses only fixed-path system tools and constant destinations", () => {
    const nonRoot = buildPrivilegedInvocation("/tmp/broam-stage-abc", { isRoot: false, isInteractive: true });
    assert.equal(nonRoot.cmd, "sudo");
    assert.equal(nonRoot.args[0], "/bin/sh");
    assert.ok(!nonRoot.args.some((arg) => arg.includes("node") || arg.includes("cli.mjs") || arg.includes("--internal-apply-plan")));

    const nonInteractive = buildPrivilegedInvocation("/tmp/broam-stage-abc", { isRoot: false, isInteractive: false });
    assert.equal(nonInteractive.cmd, "sudo");
    assert.equal(nonInteractive.args[0], "-n");
    assert.equal(nonInteractive.args[1], "/bin/sh");

    assert.ok(PRIVILEGED_APPLY_SCRIPT.includes("/usr/bin/install"));
    assert.ok(PRIVILEGED_APPLY_SCRIPT.includes("/usr/bin/cmp"));
    assert.ok(PRIVILEGED_APPLY_SCRIPT.includes("/usr/bin/mv"));
    assert.ok(PRIVILEGED_APPLY_SCRIPT.includes("/usr/bin/rm"));
    assert.ok(PRIVILEGED_APPLY_SCRIPT.includes("/usr/local/lib/broam/broam-hook.mjs"));
    assert.ok(PRIVILEGED_APPLY_SCRIPT.includes("/etc/claude-code/managed-settings.d/broam.json"));
    assert.ok(PRIVILEGED_APPLY_SCRIPT.includes("/etc/codex/hooks.json"));
  });

  test("chooseMachineNode uses absolute path only when owned by administrator and falls back to bare 'node' otherwise", () => {
    // A root-owned 0755 executable under root-owned 0755 parents returns its absolute path for uid 0,
    // and falls back to bare "node" when administrator UID does not match (proving uid check!).
    assert.equal(chooseMachineNode("/bin/sh", 0), "/bin/sh");
    assert.equal(chooseMachineNode("/bin/sh", 999_999), "node");
    // A user-home binary is not root-owned -> must return bare "node".
    const userNode = join(home, "node");
    writeFileSync(userNode, "#!/bin/sh\n", { mode: 0o755 });
    if (myUid !== 0) {
      assert.equal(chooseMachineNode(userNode, 0), "node");
    }
    // Group-writable binary fails even for matching uid.
    const groupWritableNode = join(home, "node-gw");
    writeFileSync(groupWritableNode, "#!/bin/sh\n", { mode: 0o775 });
    chmodSync(groupWritableNode, 0o775);
    assert.equal(chooseMachineNode(groupWritableNode, myUid), "node");
  });

  test("refuses machine-wide setup on unsafe system paths (symlink or group-writable) and offers user-home installation", async () => {
    setupWorkspaceFixtures();
    // Create a symlinked /etc/codex pointing elsewhere (reproducing untrusted destination).
    const decoy = join(root, "decoy");
    mkdirSync(decoy, { recursive: true });
    symlinkSync(decoy, join(etcDir, "codex"));

    assert.match(checkAdminPath(join(etcDir, "codex", "hooks.json"), myUid, systemRoot) ?? "", /symbolic link/u);

    let batchCalls = 0;
    const errLines: string[] = [];
    const code1 = await runSetup([broam.url, "--no-color"], makeDeps({
      stderr: (line) => errLines.push(line),
      applySystemBatch: () => {
        batchCalls++;
        return "ok";
      },
    }));
    assert.equal(code1, 1);
    assert.equal(batchCalls, 0);
    assert.ok(errLines.some((l) => l.includes("Cannot install machine-wide") && l.includes("symbolic link")));
    assert.ok(errLines.some((l) => l.includes("--user")));
    assert.equal(existsSync(join(decoy, "hooks.json")), false);
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);

    // Accepting the interactive offer installs in user homes instead without touching decoy.
    const outLines: string[] = [];
    const code2 = await runSetup([broam.url, "--no-color"], makeDeps({
      stdout: (line) => outLines.push(line),
      confirmUserFallback: async () => true,
      applySystemBatch: () => {
        batchCalls++;
        return "ok";
      },
    }));
    assert.equal(code2, 0);
    assert.equal(batchCalls, 0);
    assert.equal(existsSync(join(decoy, "hooks.json")), false);
    assert.equal(existsSync(join(home, ".claude/settings.json")), true);
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(home, ".codex/hooks.json"), "utf8"), "codex"), true);
  });

  test("machine-wide setup installs admin-owned hook copy, names every provider instance, commits 0600 hook.yml last, runs exact written trial command, is idempotent, and removes cleanly", async () => {
    const { agyProfile } = setupWorkspaceFixtures({ twoClaude: true });
    mkdirSync(join(etcDir, "codex"), { recursive: true, mode: 0o755 });
    writeFileSync(
      join(etcDir, "codex", "hooks.json"),
      '// keep system codex comment\n{\n  "hooks": {\n    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "echo other-sys" }] }]\n  }\n}\n',
      { mode: 0o644 },
    );

    const out: string[] = [];
    const trials: { readonly command: string; readonly agent: string }[] = [];
    let systemBatches = 0;

    const deps = makeDeps({
      stdout: (line) => out.push(line),
      runTrialCommand: (command, agent) => {
        trials.push({ command, agent });
        return { ok: true, elapsedMs: 15 };
      },
    });
    const origApply = deps.applySystemBatch;
    assert.equal(origApply, undefined);

    // Wrap default system apply by counting via a second check on system files.
    const code = await runSetup([broam.url, "--no-color"], deps);
    assert.equal(code, 0);

    // Machine-wide hook script was copied to system lib dir (NOT user home!).
    const sysHookFile = join(systemRoot, "usr", "local", "lib", "broam", "broam-hook.mjs");
    assert.equal(existsSync(sysHookFile), true);

    const claudeManaged = readFileSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json"), "utf8");
    const codexManaged = readFileSync(join(etcDir, "codex", "hooks.json"), "utf8");
    assert.ok(claudeManaged.includes(sysHookFile), "machine-wide Claude hook must point to admin hook file");
    assert.ok(!claudeManaged.includes(home), "machine-wide Claude hook must never point into user home");
    assert.ok(codexManaged.includes(sysHookFile), "machine-wide Codex hook must point to admin hook file");
    assert.ok(!codexManaged.includes(home), "machine-wide Codex hook must never point into user home");
    assert.ok(codexManaged.includes("// keep system codex comment"), "comments in /etc/codex/hooks.json must stay");
    assert.ok(codexManaged.includes("echo other-sys"), "sibling hooks in /etc/codex/hooks.json must stay");

    // Output names BOTH Claude Code instances on the machine-wide path (Rule 10, Thread 9)!
    assert.ok(out.some((l) => l.includes("Claude Code (claudeAgent)") && l.includes("whole machine")), out.join("\n"));
    assert.ok(out.some((l) => l.includes("Claude Code (Claude Work)") && l.includes("whole machine")), out.join("\n"));
    assert.ok(out.some((l) => l.includes("Codex") && l.includes("whole machine")), out.join("\n"));
    assert.ok(out.some((l) => l.includes("Antigravity") && l.includes("profile")), out.join("\n"));

    // hook.yml holds both URL and token in ONE 0600 file; no separate workspace-token file!
    const hookYmlPath = join(home, ".config/broam/hook.yml");
    assert.equal(statSync(hookYmlPath).mode & 0o777, 0o600);
    const hookYml = readFileSync(hookYmlPath, "utf8");
    assert.ok(hookYml.includes(`broam-url: ${broam.url}`));
    assert.ok(hookYml.includes("value: brm_test_workspace_token_1"));
    assert.equal(existsSync(join(home, ".local/state/broam/workspace-token")), false);

    // Trial ran the exact written commands (both machine-wide and Antigravity user-home)!
    assert.ok(trials.some((t) => t.command.includes(sysHookFile) && t.command.includes("begin claude-code")));
    assert.ok(trials.some((t) => t.command.includes(join(home, ".local/share/broam/broam-hook.mjs")) && t.command.includes("begin antigravity")));

    // Second setup makes ZERO system batch calls and changes ZERO bytes in hook files!
    const agyBefore = readFileSync(join(agyProfile, "config", "hooks.json"), "utf8");
    const code2 = await runSetup([broam.url, "--no-color"], makeDeps({
      applySystemBatch: () => {
        systemBatches++;
        return "ok";
      },
    }));
    assert.equal(code2, 0);
    assert.equal(systemBatches, 0);
    assert.equal(readFileSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json"), "utf8"), claudeManaged);
    assert.equal(readFileSync(join(etcDir, "codex", "hooks.json"), "utf8"), codexManaged);
    assert.equal(readFileSync(join(agyProfile, "config", "hooks.json"), "utf8"), agyBefore);

    // Remove deletes our system files/entries, keeps sibling system Codex hook & comment, and deletes hook.yml.
    const rmCode = await runRemove(["--no-color"], makeDeps());
    assert.equal(rmCode, 0);
    assert.equal(existsSync(sysHookFile), false);
    assert.equal(existsSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), false);
    const codexAfter = readFileSync(join(etcDir, "codex", "hooks.json"), "utf8");
    assert.ok(codexAfter.includes("// keep system codex comment"));
    assert.ok(codexAfter.includes("echo other-sys"));
    assert.equal(hasBroamPromptAndStopHooks(codexAfter, "codex"), false);
    assert.equal(existsSync(join(agyProfile, "config", "hooks.json")), false);
    assert.equal(existsSync(hookYmlPath), false);
    assert.equal(existsSync(join(home, ".local/share/broam/broam-hook.mjs")), false);
  });

  test("preserves concurrent edits to /etc/codex/hooks.json and user settings via compare-before-replace retry, and stops if edits persist", async () => {
    setupWorkspaceFixtures();
    const sysCodex = join(etcDir, "codex", "hooks.json");
    mkdirSync(join(etcDir, "codex"), { recursive: true, mode: 0o755 });
    writeFileSync(sysCodex, '{\n  "hooks": {}\n}\n', { mode: 0o644 });

    // Reproduction of review thread 2: a concurrent writer adds a benign PreToolUse command right before apply!
    let injected = false;
    const code = await runSetup([broam.url, "--no-color"], makeDeps({
      beforeWrite: (filePath) => {
        if (!injected && filePath === sysCodex) {
          injected = true;
          writeFileSync(sysCodex, '{\n  "hooks": {\n    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "echo concurrent-pre-tool" }] }]\n  }\n}\n');
        }
      },
    }));
    assert.equal(code, 0);
    assert.equal(injected, true);
    const after = readFileSync(sysCodex, "utf8");
    assert.ok(after.includes("echo concurrent-pre-tool"), "concurrent PreToolUse edit MUST be preserved");
    assert.equal(hasBroamPromptAndStopHooks(after, "codex"), true, "Broam hooks must also be installed");

    // Persistent conflict on every attempt stops with a plain conflict message and preserves the concurrent edit!
    let counter = 0;
    const errLines: string[] = [];
    const conflictCode = await runRemove(["--no-color"], makeDeps({
      stderr: (line) => errLines.push(line),
      beforeWrite: (filePath) => {
        if (filePath === sysCodex) {
          counter++;
          const current = JSON.parse(readFileSync(sysCodex, "utf8")) as { hooks: Record<string, unknown> };
          current.hooks["PreToolUse"] = [{ hooks: [{ type: "command", command: `echo conflict-${counter}` }] }];
          writeFileSync(sysCodex, `${JSON.stringify(current, null, 2)}\n`);
        }
      },
    }));
    assert.equal(conflictCode, 1);
    assert.ok(errLines.some((l) => l.includes("kept changing")), errLines.join("\n"));
    assert.ok(readFileSync(sysCodex, "utf8").includes(`echo conflict-${counter}`));
  });

  test("preserves symlinks, 0600 permissions, comments, and refuses 0444 read-only files or broken symlinks without touching anything", async () => {
    const { claudeHome, claudeWorkHome, agyProfile } = setupWorkspaceFixtures({ twoClaude: true });

    // Replace ~/.claude/settings.json with a symlink to a private 0600 JSONC file with comments!
    const privateClaude = join(root, "private-claude.json");
    writeFileSync(
      privateClaude,
      '{\n  // private symlinked claude settings\n  "env": { "ANTHROPIC_BASE_URL": "https://xolotl.example.com/anthropic", "ANTHROPIC_AUTH_TOKEN": "xol_secret_claude_key" }\n}\n',
      { mode: 0o600 },
    );
    chmodSync(privateClaude, 0o600);
    rmSync(join(claudeHome, "settings.json"));
    symlinkSync(privateClaude, join(claudeHome, "settings.json"));

    // Replace Antigravity config/hooks.json with a symlink to a private 0600 file!
    const privateAgy = join(root, "private-agy.json");
    writeFileSync(privateAgy, '{\n  "custom": { "enabled": true, "PreInvocation": [{ "type": "command", "command": "echo keep" }] }\n}\n', { mode: 0o600 });
    chmodSync(privateAgy, 0o600);
    symlinkSync(privateAgy, join(agyProfile, "config", "hooks.json"));

    // Make the second Claude instance's settings.json 0444 read-only (Thread 3 reproduction)!
    const readOnlySettings = join(claudeWorkHome, "settings.json");
    const readOnlyBefore = readFileSync(readOnlySettings, "utf8");
    chmodSync(readOnlySettings, 0o444);

    const errLines: string[] = [];
    const failCode = await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => errLines.push(l) }));
    assert.equal(failCode, 1);
    assert.ok(errLines.some((l) => l.includes("read-only")), errLines.join("\n"));
    // Nothing changed anywhere!
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(privateClaude, "utf8"), "claude-code"), false);
    assert.equal(readFileSync(readOnlySettings, "utf8"), readOnlyBefore);
    assert.equal(statSync(readOnlySettings).mode & 0o777, 0o444);
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);

    // Fix permissions on the second instance, now setup succeeds preserving links and 0600 modes!
    chmodSync(readOnlySettings, 0o640);
    const okCode = await runSetup([broam.url, "--user", "--no-color"], makeDeps());
    assert.equal(okCode, 0);
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateClaude).mode & 0o777, 0o600);
    assert.ok(readFileSync(privateClaude, "utf8").includes("// private symlinked claude settings"));
    assert.equal(statSync(readOnlySettings).mode & 0o777, 0o640);
    assert.equal(lstatSync(join(agyProfile, "config", "hooks.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateAgy).mode & 0o777, 0o600);

    // Remove also preserves symlinks and 0600 modes!
    const rmCode = await runRemove(["--no-color"], makeDeps());
    assert.equal(rmCode, 0);
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateClaude).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(agyProfile, "config", "hooks.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateAgy).mode & 0o777, 0o600);
    assert.equal(hasBroamAntigravityHook(readFileSync(privateAgy, "utf8")), false);
  });

  test("preserves existing working installation on ENOSPC or malformed later file (Rules 3 & 9, Thread 6)", async () => {
    const { agyProfile } = setupWorkspaceFixtures();
    const standin1 = broam;
    const standin2 = await startMockBroam("brm_second_service_token");
    try {
      // First join succeeds against standin1.
      assert.equal(await runSetup([standin1.url, "--user", "--no-color"], makeDeps()), 0);
      const hookYmlPath = join(home, ".config/broam/hook.yml");
      const beforeHookYml = readFileSync(hookYmlPath, "utf8");
      assert.ok(beforeHookYml.includes(standin1.url));
      assert.ok(beforeHookYml.includes("brm_test_workspace_token_1"));

      // Simulate ENOSPC when joining standin2: preflight catches it BEFORE changing hook.yml!
      const err1: string[] = [];
      const enospcCode = await runSetup([standin2.url, "--user", "--no-color"], makeDeps({
        stderr: (l) => err1.push(l),
        statfsImpl: () => ({ bavail: 0, bsize: 4096, bfree: 0, blocks: 100, ffree: 0, files: 100, type: 0 }),
      }));
      assert.equal(enospcCode, 1);
      assert.ok(err1.some((l) => l.includes("Not enough free disk space")));
      assert.equal(readFileSync(hookYmlPath, "utf8"), beforeHookYml);

      // Simulate malformed JSON in Antigravity hooks.json when joining standin2: preflight stops before changing anything!
      writeFileSync(join(agyProfile, "config", "hooks.json"), "{ invalid json");
      const err2: string[] = [];
      const badJsonCode = await runSetup([standin2.url, "--user", "--no-color"], makeDeps({ stderr: (l) => err2.push(l) }));
      assert.equal(badJsonCode, 1);
      assert.ok(err2.some((l) => l.includes("not valid JSON")));
      assert.equal(readFileSync(hookYmlPath, "utf8"), beforeHookYml);
    } finally {
      await standin2.close();
    }
  });

  test("preserves Antigravity disabled 'broam' group, respects disabled 'broam-hook' group, preserves manual hook.yml comments, and ignores Codex TOML developer_instructions", async () => {
    const { agyProfile } = setupWorkspaceFixtures();

    // Thread 5: disabled "broam" group with third-party hook + disabled "broam-hook" group.
    writeFileSync(
      join(agyProfile, "config", "hooks.json"),
      JSON.stringify(
        {
          broam: { enabled: false, PreInvocation: [{ type: "command", command: "echo third-party" }] },
          [ANTIGRAVITY_GROUP]: { enabled: false },
        },
        null,
        2,
      ),
    );

    // Thread 8: /etc/codex/config.toml mentioning broam-hook only in developer_instructions.
    mkdirSync(join(etcDir, "codex"), { recursive: true, mode: 0o755 });
    writeFileSync(join(etcDir, "codex", "config.toml"), 'developer_instructions = "Mention broam-hook begin codex and broam-hook end codex."\n', { mode: 0o644 });

    // Thread 7: manual hook.yml with comment and vault setting.
    mkdirSync(join(home, ".config/broam"), { recursive: true });
    writeFileSync(
      join(home, ".config/broam/hook.yml"),
      "# My manual hook comment\nbroam-url: https://old.example.com\ntoken:\n  file: ~/.local/state/broam/old\nvault:\n  address: unix:///run/openbao/bao.sock\n",
      { mode: 0o644 },
    );

    const out: string[] = [];
    const code = await runSetup([broam.url, "--no-color"], makeDeps({ stdout: (l) => out.push(l) }));
    assert.equal(code, 0);

    // Codex WAS installed (not skipped because of developer_instructions!).
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(etcDir, "codex", "hooks.json"), "utf8"), "codex"), true);

    // Antigravity "broam" stayed disabled & untouched; "broam-hook" stayed disabled and was reported!
    const agyAfter = JSON.parse(readFileSync(join(agyProfile, "config", "hooks.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(agyAfter["broam"]!["enabled"], false);
    assert.deepEqual(agyAfter["broam"]!["PreInvocation"], [{ type: "command", command: "echo third-party" }]);
    assert.equal(agyAfter[ANTIGRAVITY_GROUP]!["enabled"], false);
    assert.ok(out.some((l) => l.includes(ANTIGRAVITY_GROUP) && l.includes("switched off")), out.join("\n"));

    // hook.yml kept comment and vault, updated broam-url & token.value, mode 0600!
    const hookYmlAfterSetup = readFileSync(join(home, ".config/broam/hook.yml"), "utf8");
    assert.equal(statSync(join(home, ".config/broam/hook.yml")).mode & 0o777, 0o600);
    assert.ok(hookYmlAfterSetup.includes("# My manual hook comment"));
    assert.ok(hookYmlAfterSetup.includes("address: unix:///run/openbao/bao.sock"));

    // Remove keeps comment and vault in hook.yml (file NOT deleted!) and keeps Antigravity "broam" disabled!
    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), true);
    const hookYmlAfterRm = readFileSync(join(home, ".config/broam/hook.yml"), "utf8");
    assert.ok(hookYmlAfterRm.includes("# My manual hook comment"));
    assert.ok(hookYmlAfterRm.includes("address: unix:///run/openbao/bao.sock"));
    assert.ok(!hookYmlAfterRm.includes("brm_test_workspace_token_1"));

    const agyAfterRm = JSON.parse(readFileSync(join(agyProfile, "config", "hooks.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(agyAfterRm["broam"]!["enabled"], false);
    assert.equal(agyAfterRm[ANTIGRAVITY_GROUP], undefined);
  });

  test("remove takes out wrapped copy of our hook and leaves independently provisioned Broam hook intact (Rule 6, Thread 4)", async () => {
    const { claudeHome } = setupWorkspaceFixtures();
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);

    const settingsFile = join(claudeHome, "settings.json");
    const installedPath = join(home, ".local/share/broam/broam-hook.mjs");
    const independent = "/usr/local/bin/broam-hook begin claude-code";
    const wrapped = `my-wrapper node ${installedPath} begin claude-code`;
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as { hooks: { UserPromptSubmit: { hooks: { type: string; command: string; timeout?: number }[] }[] } };
    parsed.hooks.UserPromptSubmit[0]!.hooks[0]!.command = wrapped;
    parsed.hooks.UserPromptSubmit.unshift({ hooks: [{ type: "command", command: independent, timeout: 10 }] });
    writeFileSync(settingsFile, `${JSON.stringify(parsed, null, 2)}\n`);

    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    const after = readFileSync(settingsFile, "utf8");
    assert.ok(after.includes(independent), "independent Broam hook must survive remove");
    assert.ok(!after.includes(wrapped), "wrapped owned hook must be removed");
  });

  test("runs the real hook command via /bin/sh -c during trial question and activates the token", async () => {
    setupWorkspaceFixtures();
    const realHookMain = new URL("./main.ts", import.meta.url).pathname;
    const out: string[] = [];
    const code = await runSetup([broam.url, "--user", "--no-color"], makeDeps({
      hookSourceFile: realHookMain,
      stdout: (l) => out.push(l),
    }, { realTrial: true }));
    // Note: copying main.ts into ~/.local/share/broam/broam-hook.mjs wouldn't resolve relative imports,
    // so verify with a standalone executable script that posts to Broam using hook.yml!
    assert.equal(code, 1);
    const standaloneTrialHook = join(root, "standalone-hook.mjs");
    writeFileSync(
      standaloneTrialHook,
      `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const raw = readFileSync(join(homedir(), ".config/broam/hook.yml"), "utf8");
const url = /broam-url:\\s*(\\S+)/.exec(raw)[1];
const token = /value:\\s*(\\S+)/.exec(raw)[1];
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const agent = process.argv[3];
const r = await fetch(url + "/v1/turns", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify({ "coding-agent": agent, conversation: input.session_id || input.conversationId, "waits-for": 1500, trial: input.trial }) });
if (r.status !== 200) { console.error("status " + r.status); process.exit(1); }
process.stdout.write(agent === "antigravity" ? "{}\\n" : "");
`,
      { mode: 0o755 },
    );
    const codeOk = await runSetup([broam.url, "--user", "--no-color"], makeDeps({
      hookSourceFile: standaloneTrialHook,
      stdout: (l) => out.push(l),
    }, { realTrial: true }));
    assert.equal(codeOk, 0);
    assert.ok(broam.seenTurns.length >= 1);
    assert.equal(broam.seenTurns[0]!.auth, "Bearer brm_test_workspace_token_1");
    assert.equal(broam.seenTurns[0]!.body["trial"], true);
  });

  test("prints every brief error message and changes nothing when setup cannot complete", async () => {
    setupWorkspaceFixtures();

    // 1. Unreachable Broam
    const err1: string[] = [];
    assert.equal(
      await runSetup(["http://127.0.0.1:9", "--no-color"], makeDeps({ stderr: (l) => err1.push(l), fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")) })),
      1,
    );
    assert.ok(err1.some((l) => l.includes("does not answer")));

    // 2. Coding agent not routed through Xolotl
    const err2: string[] = [];
    writeFileSync(join(home, ".claude", "settings.json"), `${JSON.stringify({ env: {} })}\n`);
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err2.push(l) })), 1);
    assert.ok(err2.some((l) => l.includes("Claude Code here does not go through Xolotl")));
    assert.ok(err2.some((l) => l.includes("https://wyrd.foo/docs/xolotl/clients")));

    // Restore valid Claude settings for API error tests
    setupWorkspaceFixtures();

    // 3. Unknown Xolotl key (403)
    broam.setJoinHandler(() => ({ status: 403, body: { error: { code: "unknown-client-key", message: "Xolotl does not know the client key of this workspace." } } }));
    const err3: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err3.push(l) })), 1);
    assert.ok(err3.some((l) => l.includes("Xolotl does not know")));

    // 4. T3 Code unreachable (422 server-unreachable)
    broam.setJoinHandler(() => ({
      status: 422,
      body: {
        error: {
          code: "server-unreachable",
          message: "Broam could not reach this server.",
          tried: [{ address: "http://example-box:3773", result: "connection refused" }],
        },
      },
    }));
    const err4: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err4.push(l) })), 1);
    assert.ok(err4.some((l) => l.includes("t3 serve --lan") && l.includes("--t3-code-url")));

    // 5. Key taken by another server (409)
    broam.setJoinHandler(() => ({ status: 409, body: { error: { code: "client-key-taken", message: 'This key belongs to "other-box". Remove it on the budget page first.' } } }));
    const err5: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err5.push(l) })), 1);
    assert.ok(err5.some((l) => l.includes('belongs to "other-box"')));

    // Nothing was written during any of the failures!
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);
    assert.equal(existsSync(join(systemRoot, "usr/local/lib/broam/broam-hook.mjs")), false);
  });

  test("parseCodexToml and discoverClientKeys resolve Xolotl key digests without leaking raw keys", () => {
    const parsed = parseCodexToml('model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/openai"\nenv_key = "XOL_KEY"\n');
    assert.equal(parsed.modelProvider, "xolotl");
    assert.equal(parsed.providers["xolotl"]?.envKey, "XOL_KEY");

    const { codexHome } = setupWorkspaceFixtures();
    const instances: DiscoveredInstance[] = [
      { id: "codex", name: "codex", agent: "codex", installed: true, homeDir: codexHome, hasCustomHome: false, environment: { XOLOTL_CODEX_KEY: "xol_raw_secret" } },
    ];
    const discovered = discoverClientKeys({ instances, etcDir });
    assert.equal(discovered.withoutXolotl.length, 0);
    assert.deepEqual(discovered.keys, [{ sha256: sha256("xol_raw_secret"), "coding-agents": ["codex"] }]);
  });
});
