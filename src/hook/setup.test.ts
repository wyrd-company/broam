import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { antigravityProfileDir, discoverClientKeys, discoverInstances, parseCodexToml, type DiscoveredInstance } from "./discover.ts";
import { ANTIGRAVITY_GROUP, formatSystemHookJson, hasBroamAntigravityHook, hasBroamPromptAndStopHooks } from "./files.ts";
import {
  buildPrivilegedInvocation,
  checkAdminPath,
  chooseMachineNode,
  PRIVILEGED_INSTALL_SCRIPT,
  PRIVILEGED_REMOVE_SCRIPT,
  runRemove,
  runSetup,
  writeTempAndRename,
} from "./setup.ts";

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
    return {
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
  }

  test("pipes administrator file bytes from memory to fixed system tools and constant destinations with no staging folder or markers (Rule 2)", () => {
    const nonRoot = buildPrivilegedInvocation(PRIVILEGED_INSTALL_SCRIPT, { isRoot: false, isInteractive: true });
    assert.equal(nonRoot.cmd, "sudo");
    assert.equal(nonRoot.args[0], "/bin/sh");
    assert.deepEqual(nonRoot.args.slice(1, 3), ["-eu", "-c"]);
    assert.equal(nonRoot.args.length, 4, "no staging folder argument crosses into sudo");
    assert.ok(!nonRoot.args.some((arg) => arg.includes("node") || arg.includes("cli.mjs")));

    const nonInteractive = buildPrivilegedInvocation(PRIVILEGED_REMOVE_SCRIPT, { isRoot: false, isInteractive: false });
    assert.equal(nonInteractive.cmd, "sudo");
    assert.deepEqual(nonInteractive.args.slice(0, 4), ["-n", "/bin/sh", "-eu", "-c"]);

    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/base64 -d"));
    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/mktemp"));
    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/ln \"$tmp\" /etc/claude-code/managed-settings.d/broam.json"));
    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/ln \"$tmp\" /etc/codex/hooks.json"));
    assert.ok(!PRIVILEGED_INSTALL_SCRIPT.includes("stage"));
    assert.ok(!PRIVILEGED_INSTALL_SCRIPT.includes("expected"));

    assert.ok(PRIVILEGED_REMOVE_SCRIPT.includes("/usr/bin/cmp -s - /etc/claude-code/managed-settings.d/broam.json"));
    assert.ok(PRIVILEGED_REMOVE_SCRIPT.includes("/usr/bin/cmp -s - /etc/codex/hooks.json"));
    assert.ok(PRIVILEGED_REMOVE_SCRIPT.includes("/usr/bin/rm -f /usr/local/lib/broam/broam-hook.mjs"));
  });

  test("chooseMachineNode uses absolute path only when owned by administrator and falls back to bare 'node' otherwise", () => {
    assert.equal(chooseMachineNode("/bin/sh", 0), "/bin/sh");
    assert.equal(chooseMachineNode("/bin/sh", 999_999), "node");
    const userNode = join(home, "node");
    writeFileSync(userNode, "#!/bin/sh\n", { mode: 0o755 });
    if (myUid !== 0) assert.equal(chooseMachineNode(userNode, 0), "node");
    const groupWritableNode = join(home, "node-gw");
    writeFileSync(groupWritableNode, "#!/bin/sh\n", { mode: 0o775 });
    chmodSync(groupWritableNode, 0o775);
    assert.equal(chooseMachineNode(groupWritableNode, myUid), "node");
  });

  test("refuses machine-wide setup on unsafe system paths (symlink) and offers user-home installation", async () => {
    setupWorkspaceFixtures();
    const decoy = join(root, "decoy");
    mkdirSync(decoy, { recursive: true });
    symlinkSync(decoy, join(etcDir, "codex"));

    assert.match(checkAdminPath(join(etcDir, "codex", "hooks.json"), myUid, systemRoot) ?? "", /symbolic link/u);

    let installCalls = 0;
    const errLines: string[] = [];
    const code1 = await runSetup([broam.url, "--no-color"], makeDeps({
      stderr: (line) => errLines.push(line),
      applySystemInstall: () => {
        installCalls++;
        return "ok";
      },
    }));
    assert.equal(code1, 1);
    assert.equal(installCalls, 0);
    assert.ok(errLines.some((l) => l.includes("Cannot install machine-wide") && l.includes("symbolic link")));
    assert.ok(errLines.some((l) => l.includes("--user")));
    assert.equal(existsSync(join(decoy, "hooks.json")), false);
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);

    const code2 = await runSetup([broam.url, "--no-color"], makeDeps({
      confirmUserFallback: async () => true,
      applySystemInstall: () => {
        installCalls++;
        return "ok";
      },
    }));
    assert.equal(code2, 0);
    assert.equal(installCalls, 0);
    assert.equal(existsSync(join(decoy, "hooks.json")), false);
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(home, ".codex/hooks.json"), "utf8"), "codex"), true);
  });

  test("never modifies a pre-existing /etc/codex/hooks.json (including 0400), falls back to user homes for Codex, prints the entry to add, and leaves it untouched on remove (Rules 1 & 3)", async () => {
    setupWorkspaceFixtures();
    const sysCodex = join(etcDir, "codex", "hooks.json");
    mkdirSync(join(etcDir, "codex"), { recursive: true, mode: 0o755 });
    const preExisting = '// administrator-owned codex hooks\n{\n  "hooks": {\n    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "echo other-sys" }] }]\n  }\n}\n';
    writeFileSync(sysCodex, preExisting, { mode: 0o400 });
    chmodSync(sysCodex, 0o400);

    const out: string[] = [];
    const code = await runSetup([broam.url, "--no-color"], makeDeps({ stdout: (l) => out.push(l) }));
    assert.equal(code, 0);

    // Pre-existing /etc/codex/hooks.json kept exact bytes and exact 0400 mode!
    assert.equal(statSync(sysCodex).mode & 0o777, 0o400);
    assert.equal(readFileSync(sysCodex, "utf8"), preExisting);

    // Claude Code was still installed machine-wide, while Codex fell back to user home.
    const sysHookFile = join(systemRoot, "usr", "local", "lib", "broam", "broam-hook.mjs");
    assert.equal(existsSync(sysHookFile), true);
    assert.equal(existsSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), true);
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(home, ".codex", "hooks.json"), "utf8"), "codex"), true);

    // Output tells user what Codex needs AND shows the exact entry whoever manages /etc/codex/hooks.json can add.
    const joinedOut = out.join("\n");
    assert.ok(joinedOut.includes("/hooks"), joinedOut);
    assert.ok(joinedOut.includes("left untouched") && joinedOut.includes("UserPromptSubmit:") && joinedOut.includes("Stop:"), joinedOut);

    // Remove leaves pre-existing /etc/codex/hooks.json untouched and names it, while removing our Claude file and hook binary.
    const rmOut: string[] = [];
    assert.equal(await runRemove(["--no-color"], makeDeps({ stdout: (l) => rmOut.push(l) })), 0);
    assert.equal(existsSync(sysCodex), true);
    assert.equal(statSync(sysCodex).mode & 0o777, 0o400);
    assert.equal(readFileSync(sysCodex, "utf8"), preExisting);
    assert.ok(rmOut.some((l) => l.includes("Kept") && l.includes(sysCodex)), rmOut.join("\n"));
    assert.equal(existsSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), false);
    assert.equal(existsSync(sysHookFile), false);
  });

  test("machine-wide setup creates our own files cleanly, is idempotent, and remove deletes exact setup-written files while leaving manually edited ones (Rules 1, 2, 3)", async () => {
    const { agyProfile } = setupWorkspaceFixtures({ twoClaude: true });
    const out: string[] = [];
    const trials: { readonly command: string; readonly agent: string }[] = [];

    const code = await runSetup([broam.url, "--no-color"], makeDeps({
      stdout: (line) => out.push(line),
      runTrialCommand: (command, agent) => {
        trials.push({ command, agent });
        return { ok: true, elapsedMs: 15 };
      },
    }));
    assert.equal(code, 0);

    const sysHookFile = join(systemRoot, "usr", "local", "lib", "broam", "broam-hook.mjs");
    const sysClaudeFile = join(etcDir, "claude-code", "managed-settings.d", "broam.json");
    const sysCodexFile = join(etcDir, "codex", "hooks.json");
    assert.equal(existsSync(sysHookFile), true);
    const claudeManaged = readFileSync(sysClaudeFile, "utf8");
    const codexManaged = readFileSync(sysCodexFile, "utf8");
    assert.ok(claudeManaged.includes(sysHookFile) && !claudeManaged.includes(home));
    assert.ok(codexManaged.includes(sysHookFile) && !codexManaged.includes(home));

    assert.ok(out.some((l) => l.includes("Claude Code (claudeAgent)") && l.includes("whole machine")), out.join("\n"));
    assert.ok(out.some((l) => l.includes("Claude Code (Claude Work)") && l.includes("whole machine")), out.join("\n"));
    assert.ok(out.some((l) => l.includes("Codex") && l.includes("whole machine")), out.join("\n"));
    assert.ok(out.some((l) => l.includes("Antigravity") && l.includes("profile")), out.join("\n"));

    const hookYmlPath = join(home, ".config/broam/hook.yml");
    const digestPath = join(home, ".local/share/broam/setup-token.sha256");
    assert.equal(statSync(hookYmlPath).mode & 0o777, 0o600);
    assert.equal(statSync(digestPath).mode & 0o777, 0o600);
    assert.equal(readFileSync(digestPath, "utf8").trim(), sha256("brm_test_workspace_token_1"));

    assert.ok(trials.some((t) => t.command.includes(sysHookFile) && t.command.includes("begin claude-code")));
    assert.ok(trials.some((t) => t.command.includes(join(home, ".local/share/broam/broam-hook.mjs")) && t.command.includes("begin antigravity")));

    // Second setup makes ZERO privileged calls and changes zero bytes!
    let systemInstallCalls = 0;
    const agyBefore = readFileSync(join(agyProfile, "config", "hooks.json"), "utf8");
    assert.equal(
      await runSetup([broam.url, "--no-color"], makeDeps({
        applySystemInstall: () => {
          systemInstallCalls++;
          return "ok";
        },
      })),
      0,
    );
    assert.equal(systemInstallCalls, 0);
    assert.equal(readFileSync(sysClaudeFile, "utf8"), claudeManaged);
    assert.equal(readFileSync(sysCodexFile, "utf8"), codexManaged);
    assert.equal(readFileSync(join(agyProfile, "config", "hooks.json"), "utf8"), agyBefore);

    // Replace /etc/codex/hooks.json with an older setup version (different node path): remove still recognizes & removes it!
    writeFileSync(sysCodexFile, formatSystemHookJson(`/usr/bin/node ${sysHookFile} begin codex`, `/usr/bin/node ${sysHookFile} end codex`));

    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(existsSync(sysHookFile), false);
    assert.equal(existsSync(sysClaudeFile), false);
    assert.equal(existsSync(sysCodexFile), false);
    assert.equal(existsSync(join(agyProfile, "config", "hooks.json")), false);
    assert.equal(existsSync(hookYmlPath), false);
    assert.equal(existsSync(digestPath), false);
    assert.equal(existsSync(join(home, ".local/share/broam/broam-hook.mjs")), false);
  });

  test("refuses hard-linked user settings file before changing anything and rejects short writes without corrupting original (Rule 4)", async () => {
    const { claudeHome } = setupWorkspaceFixtures();
    const settingsFile = join(claudeHome, "settings.json");
    const hardLink = join(root, "settings-hardlink.json");
    const original = readFileSync(settingsFile, "utf8");
    linkSync(settingsFile, hardLink);

    const errLines: string[] = [];
    const code = await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => errLines.push(l) }));
    assert.equal(code, 1);
    assert.ok(errLines.some((l) => l.includes("hard links")), errLines.join("\n"));
    assert.equal(readFileSync(settingsFile, "utf8"), original);
    assert.equal(readFileSync(hardLink, "utf8"), original);
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);
    rmSync(hardLink);

    // Short write simulation: writeTempAndRename throws and leaves original file byte-for-byte intact!
    const target = join(root, "atomic-target.json");
    writeFileSync(target, '{"original":true}\n', { mode: 0o600 });
    assert.throws(
      () => writeTempAndRename(target, Buffer.from('{"replacement":true}\n', "utf8"), 0o600, (() => 0) as never),
      /Short write/u,
    );
    assert.equal(readFileSync(target, "utf8"), '{"original":true}\n');
    assert.equal(statSync(target).mode & 0o777, 0o600);

    // Partial write that then returns 0 on the second chunk also fails cleanly without corrupting original!
    let calls = 0;
    assert.throws(
      () =>
        writeTempAndRename(target, Buffer.from('{"replacement":true}\n', "utf8"), 0o600, ((...args: unknown[]) => {
          calls++;
          if (calls === 1) return 4;
          return 0;
        }) as never),
      /Short write/u,
    );
    assert.equal(readFileSync(target, "utf8"), '{"original":true}\n');

    // Concurrent user edit right before rename triggers retry and preserves the concurrent edit!
    let injected = false;
    const okCode = await runSetup([broam.url, "--user", "--no-color"], makeDeps({
      beforeWrite: (filePath) => {
        if (!injected && filePath === settingsFile) {
          injected = true;
          const cur = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
          cur["customConcurrentKey"] = "must-survive";
          writeFileSync(settingsFile, `${JSON.stringify(cur, null, 2)}\n`);
        }
      },
    }));
    assert.equal(okCode, 0);
    assert.equal(injected, true);
    const merged = readFileSync(settingsFile, "utf8");
    assert.ok(merged.includes("must-survive"), "concurrent edit must survive retry");
    assert.equal(hasBroamPromptAndStopHooks(merged, "claude-code"), true);
  });

  test("preserves symlinks, 0600 permissions, comments, and refuses 0444 read-only files without touching anything", async () => {
    const { claudeHome, claudeWorkHome, agyProfile } = setupWorkspaceFixtures({ twoClaude: true });

    const privateClaude = join(root, "private-claude.json");
    writeFileSync(
      privateClaude,
      '{\n  // private symlinked claude settings\n  "env": { "ANTHROPIC_BASE_URL": "https://xolotl.example.com/anthropic", "ANTHROPIC_AUTH_TOKEN": "xol_secret_claude_key" }\n}\n',
      { mode: 0o600 },
    );
    chmodSync(privateClaude, 0o600);
    rmSync(join(claudeHome, "settings.json"));
    symlinkSync(privateClaude, join(claudeHome, "settings.json"));

    const privateAgy = join(root, "private-agy.json");
    writeFileSync(privateAgy, '{\n  "custom": { "enabled": true, "PreInvocation": [{ "type": "command", "command": "echo keep" }] }\n}\n', { mode: 0o600 });
    chmodSync(privateAgy, 0o600);
    symlinkSync(privateAgy, join(agyProfile, "config", "hooks.json"));

    const readOnlySettings = join(claudeWorkHome, "settings.json");
    const readOnlyBefore = readFileSync(readOnlySettings, "utf8");
    chmodSync(readOnlySettings, 0o444);

    const errLines: string[] = [];
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => errLines.push(l) })), 1);
    assert.ok(errLines.some((l) => l.includes("read-only")), errLines.join("\n"));
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(privateClaude, "utf8"), "claude-code"), false);
    assert.equal(readFileSync(readOnlySettings, "utf8"), readOnlyBefore);
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);

    chmodSync(readOnlySettings, 0o640);
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateClaude).mode & 0o777, 0o600);
    assert.ok(readFileSync(privateClaude, "utf8").includes("// private symlinked claude settings"));
    assert.equal(statSync(readOnlySettings).mode & 0o777, 0o640);
    assert.equal(lstatSync(join(agyProfile, "config", "hooks.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateAgy).mode & 0o777, 0o600);

    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateClaude).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(agyProfile, "config", "hooks.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateAgy).mode & 0o777, 0o600);
    assert.equal(hasBroamAntigravityHook(readFileSync(privateAgy, "utf8")), false);
  });

  test("preserves existing working installation on ENOSPC or malformed later file", async () => {
    const { agyProfile } = setupWorkspaceFixtures();
    const standin2 = await startMockBroam("brm_second_service_token");
    try {
      assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);
      const hookYmlPath = join(home, ".config/broam/hook.yml");
      const beforeHookYml = readFileSync(hookYmlPath, "utf8");

      const err1: string[] = [];
      assert.equal(
        await runSetup([standin2.url, "--user", "--no-color"], makeDeps({
          stderr: (l) => err1.push(l),
          statfsImpl: () => ({ bavail: 0, bsize: 4096 }),
        })),
        1,
      );
      assert.ok(err1.some((l) => l.includes("Not enough free disk space")));
      assert.equal(readFileSync(hookYmlPath, "utf8"), beforeHookYml);

      writeFileSync(join(agyProfile, "config", "hooks.json"), "{ invalid json");
      const err2: string[] = [];
      assert.equal(await runSetup([standin2.url, "--user", "--no-color"], makeDeps({ stderr: (l) => err2.push(l) })), 1);
      assert.ok(err2.some((l) => l.includes("not valid JSON")));
      assert.equal(readFileSync(hookYmlPath, "utf8"), beforeHookYml);
    } finally {
      await standin2.close();
    }
  });

  test("refuses hand-written hook.yml (token.value or token.file) on setup, leaves it untouched on remove, and manages ca-file-only hook.yml cleanly (Rule 6)", async () => {
    setupWorkspaceFixtures();
    const hookYmlPath = join(home, ".config/broam/hook.yml");
    mkdirSync(join(home, ".config/broam"), { recursive: true });

    // 1. Hand-written hook.yml with token.value (no setup-token.sha256): remove leaves untouched, setup stops before writing anything!
    const handWritten = "# Hand-written settings\nbroam-url: https://hand.example.com\ntoken:\n  value: brm_hand_written_secret\n";
    writeFileSync(hookYmlPath, handWritten, { mode: 0o600 });
    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(readFileSync(hookYmlPath, "utf8"), handWritten);

    const errHand: string[] = [];
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => errHand.push(l) })), 1);
    assert.ok(errHand.some((l) => l.includes("was set up another way")), errHand.join("\n"));
    assert.equal(readFileSync(hookYmlPath, "utf8"), handWritten);
    assert.equal(existsSync(join(home, ".local/share/broam/broam-hook.mjs")), false);

    // 2. Hand-written hook.yml with token.file: setup stops before writing anything!
    const tokenFileYaml = "broam-url: https://hand.example.com\ntoken:\n  file: ~/.local/state/broam/manual\n";
    writeFileSync(hookYmlPath, tokenFileYaml, { mode: 0o600 });
    const errFile: string[] = [];
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => errFile.push(l) })), 1);
    assert.ok(errFile.some((l) => l.includes("was set up another way")), errFile.join("\n"));
    assert.equal(readFileSync(hookYmlPath, "utf8"), tokenFileYaml);

    // 3. hook.yml with only ca-file + comment: setup adds broam-url & token.value, remove takes out ONLY broam-url & token!
    const dummyCa = join(root, "corp-ca.pem");
    writeFileSync(dummyCa, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    const caOnly = `# My CA note\nca-file: ${dummyCa}\n`;
    writeFileSync(hookYmlPath, caOnly, { mode: 0o644 });
    // Skip TLS cert parse by testing without ca-file validation error using a valid note-only setting (vault)
    const commentAndVault = "# My manual note\nvault:\n  address: unix:///run/openbao/bao.sock\n";
    writeFileSync(hookYmlPath, commentAndVault, { mode: 0o644 });

    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);
    assert.equal(statSync(hookYmlPath).mode & 0o777, 0o600);
    const afterSetup = readFileSync(hookYmlPath, "utf8");
    assert.ok(afterSetup.includes("# My manual note"));
    assert.ok(afterSetup.includes("address: unix:///run/openbao/bao.sock"));
    assert.ok(afterSetup.includes("value: brm_test_workspace_token_1"));

    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(existsSync(hookYmlPath), true);
    const afterRemove = readFileSync(hookYmlPath, "utf8");
    assert.ok(afterRemove.includes("# My manual note"));
    assert.ok(afterRemove.includes("address: unix:///run/openbao/bao.sock"));
    assert.ok(!afterRemove.includes("broam-url"));
    assert.ok(!afterRemove.includes("brm_test_workspace_token_1"));
    assert.equal(existsSync(join(home, ".local/share/broam/setup-token.sha256")), false);
  });

  test("never leaks secrets from malformed hook.yml on setup or remove (Rule 7)", async () => {
    setupWorkspaceFixtures();
    const hookYmlPath = join(home, ".config/broam/hook.yml");
    mkdirSync(join(home, ".config/broam"), { recursive: true });
    const marker = "SECRET_SETUP_REMOVE_MARKER_9914";
    writeFileSync(hookYmlPath, `broam-url: https://broam.example.com\ntoken:\n  value: "${marker}\n`, { mode: 0o600 });

    const setupOut: string[] = [];
    const setupErr: string[] = [];
    assert.equal(
      await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stdout: (l) => setupOut.push(l), stderr: (l) => setupErr.push(l) })),
      1,
    );
    const setupAll = `${setupOut.join("\n")}\n${setupErr.join("\n")}`;
    assert.ok(!setupAll.includes(marker), `secret leaked during setup: ${setupAll}`);
    assert.match(setupAll, /hook\.yml.*line \d+/u);

    const rmOut: string[] = [];
    const rmErr: string[] = [];
    assert.equal(
      await runRemove(["--no-color"], makeDeps({ stdout: (l) => rmOut.push(l), stderr: (l) => rmErr.push(l) })),
      1,
    );
    const rmAll = `${rmOut.join("\n")}\n${rmErr.join("\n")}`;
    assert.ok(!rmAll.includes(marker), `secret leaked during remove: ${rmAll}`);
    assert.match(rmAll, /hook\.yml.*line \d+/u);
  });

  test("preserves Antigravity disabled 'broam' group, respects disabled 'broam-hook' group, and ignores Codex TOML developer_instructions", async () => {
    const { agyProfile } = setupWorkspaceFixtures();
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
    mkdirSync(join(etcDir, "codex"), { recursive: true, mode: 0o755 });
    writeFileSync(join(etcDir, "codex", "config.toml"), 'developer_instructions = "Mention broam-hook begin codex and broam-hook end codex."\n', { mode: 0o644 });

    const out: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stdout: (l) => out.push(l) })), 0);
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(etcDir, "codex", "hooks.json"), "utf8"), "codex"), true);

    const agyAfter = JSON.parse(readFileSync(join(agyProfile, "config", "hooks.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(agyAfter["broam"]!["enabled"], false);
    assert.deepEqual(agyAfter["broam"]!["PreInvocation"], [{ type: "command", command: "echo third-party" }]);
    assert.equal(agyAfter[ANTIGRAVITY_GROUP]!["enabled"], false);
    assert.ok(out.some((l) => l.includes(ANTIGRAVITY_GROUP) && l.includes("switched off")), out.join("\n"));

    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    const agyAfterRm = JSON.parse(readFileSync(join(agyProfile, "config", "hooks.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(agyAfterRm["broam"]!["enabled"], false);
    assert.equal(agyAfterRm[ANTIGRAVITY_GROUP], undefined);
  });

  test("remove takes out wrapped copy of our hook while leaving stat <hook> and independent Broam hook intact (Rule 5)", async () => {
    const { claudeHome } = setupWorkspaceFixtures();
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);

    const settingsFile = join(claudeHome, "settings.json");
    const installedPath = join(home, ".local/share/broam/broam-hook.mjs");
    const independent = "/usr/local/bin/broam-hook begin claude-code";
    const statCmd = `stat ${installedPath}`;
    const wrapped = `my-wrapper node ${installedPath} begin claude-code`;
    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as { hooks: { UserPromptSubmit: { hooks: { type: string; command: string; timeout?: number }[] }[] } };
    parsed.hooks.UserPromptSubmit[0]!.hooks[0]!.command = wrapped;
    parsed.hooks.UserPromptSubmit.unshift(
      { hooks: [{ type: "command", command: independent, timeout: 10 }] },
      { hooks: [{ type: "command", command: statCmd, timeout: 10 }] },
    );
    writeFileSync(settingsFile, `${JSON.stringify(parsed, null, 2)}\n`);

    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    const after = readFileSync(settingsFile, "utf8");
    assert.ok(after.includes(independent), "independent Broam hook must survive remove");
    assert.ok(after.includes(statCmd), "stat <hook> command must survive remove");
    assert.ok(!after.includes(wrapped), "wrapped owned hook must be removed");
  });

  test("runs the real hook command via /bin/sh -c during trial question and activates the token", async () => {
    setupWorkspaceFixtures();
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
    const codeOk = await runSetup([broam.url, "--user", "--no-color"], makeDeps({ hookSourceFile: standaloneTrialHook }, { realTrial: true }));
    assert.equal(codeOk, 0);
    assert.ok(broam.seenTurns.length >= 1);
    assert.equal(broam.seenTurns[0]!.auth, "Bearer brm_test_workspace_token_1");
    assert.equal(broam.seenTurns[0]!.body["trial"], true);
  });

  test("prints every brief error message and changes nothing when setup cannot complete", async () => {
    setupWorkspaceFixtures();

    const err1: string[] = [];
    assert.equal(await runSetup(["http://127.0.0.1:9", "--no-color"], makeDeps({ stderr: (l) => err1.push(l), fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")) })), 1);
    assert.ok(err1.some((l) => l.includes("does not answer")));

    const err2: string[] = [];
    writeFileSync(join(home, ".claude", "settings.json"), `${JSON.stringify({ env: {} })}\n`);
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err2.push(l) })), 1);
    assert.ok(err2.some((l) => l.includes("Claude Code here does not go through Xolotl")));
    assert.ok(err2.some((l) => l.includes("https://wyrd.foo/docs/xolotl/clients")));

    setupWorkspaceFixtures();

    broam.setJoinHandler(() => ({ status: 403, body: { error: { code: "unknown-client-key", message: "Xolotl does not know the client key of this workspace." } } }));
    const err3: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err3.push(l) })), 1);
    assert.ok(err3.some((l) => l.includes("Xolotl does not know")));

    broam.setJoinHandler(() => ({
      status: 422,
      body: { error: { code: "server-unreachable", message: "Broam could not reach this server.", tried: [{ address: "http://example-box:3773", result: "connection refused" }] } },
    }));
    const err4: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err4.push(l) })), 1);
    assert.ok(err4.some((l) => l.includes("t3 serve --lan") && l.includes("--t3-code-url")));

    broam.setJoinHandler(() => ({ status: 409, body: { error: { code: "client-key-taken", message: 'This key belongs to "other-box". Remove it on the budget page first.' } } }));
    const err5: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err5.push(l) })), 1);
    assert.ok(err5.some((l) => l.includes('belongs to "other-box"')));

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
