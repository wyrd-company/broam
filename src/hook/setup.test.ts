import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, suite, test } from "node:test";

import { antigravityProfileDir } from "./discover.ts";
import { applyPrivilegedOpsDirect, runRemove, runSetup, type PrivilegedOp } from "./setup.ts";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

suite("broam-hook setup and remove", () => {
  let root: string;
  let home: string;
  let etcDir: string;
  let binDir: string;
  let hookSource: string;
  let broamUrl: string;
  let t3Url: string;
  let joinHandler: (body: Record<string, unknown>, response: ServerResponse) => void;
  let turnHandler: (body: Record<string, unknown>, request: IncomingMessage, response: ServerResponse) => void;
  let healthOk = true;
  let seenJoins: Record<string, unknown>[] = [];
  let seenTurns: { readonly body: Record<string, unknown>; readonly auth: string | undefined }[] = [];

  const broamServer = createServer(async (request, response) => {
    if (request.url === "/healthz") {
      response.writeHead(healthOk ? 200 : 503).end(healthOk ? "ok" : "down");
      return;
    }
    const body = JSON.parse((await text(request)) || "{}") as Record<string, unknown>;
    if (request.url === "/v1/workspaces") {
      seenJoins.push(body);
      joinHandler(body, response);
      return;
    }
    if (request.url === "/v1/turns") {
      seenTurns.push({ body, auth: request.headers.authorization });
      turnHandler(body, request, response);
      return;
    }
    response.writeHead(404).end();
  });

  const t3Server = createServer((request, response) => {
    if (request.url === "/.well-known/t3/environment") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ environmentId: "env-box-1", label: "build-box", serverVersion: "0.1.18" }));
      return;
    }
    response.writeHead(404).end();
  });

  const writeExecutable = (dir: string, name: string): void => {
    const file = join(dir, name);
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "broam-setup-"));
    home = join(root, "home");
    etcDir = join(root, "etc");
    binDir = join(root, "bin");
    hookSource = join(root, "hook-bundle.mjs");
    mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
    mkdirSync(etcDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(hookSource, "#!/usr/bin/env node\nconsole.log('hook-bundle');\n", { mode: 0o755 });
    for (const tool of ["claude", "codex", "agy"]) writeExecutable(binDir, tool);

    broamServer.listen(0, "127.0.0.1");
    t3Server.listen(0, "127.0.0.1");
    await Promise.all([once(broamServer, "listening"), once(t3Server, "listening")]);
    broamUrl = `http://127.0.0.1:${(broamServer.address() as AddressInfo).port}`;
    t3Url = `http://127.0.0.1:${(t3Server.address() as AddressInfo).port}`;
    const t3Port = (t3Server.address() as AddressInfo).port;

    writeFileSync(join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ version: 1, pid: process.pid, host: "127.0.0.1", port: t3Port, origin: t3Url, serverVersion: "0.1.18" }));
    writeFileSync(
      join(home, ".t3", "userdata", "settings.json"),
      JSON.stringify({
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", enabled: true },
          codex: { driver: "codex", enabled: true },
          antigravity: { driver: "antigravity", enabled: true },
        },
      }),
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "config.toml"),
      'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\nenv_key = "XOLOTL_API_KEY"\n',
    );

    healthOk = true;
    seenJoins = [];
    seenTurns = [];
    let tokenCounter = 0;
    joinHandler = (body, response) => {
      tokenCounter++;
      const keys = (body["client-keys"] as { sha256: string }[]).map((k) => ({ sha256: k.sha256, "client-id": "agents/build-box" }));
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          "broam-version": "0.1.0",
          workspace: body["server"],
          address: (body["addresses"] as string[])[0],
          "client-keys": keys,
          held: true,
          "limits-set": false,
          token: `brm_tok_${tokenCounter}`,
        }),
      );
    };
    turnHandler = (_body, _request, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ action: "begin" }));
    };
  });

  afterEach(async () => {
    broamServer.closeAllConnections();
    t3Server.closeAllConnections();
    broamServer.close();
    t3Server.close();
    await Promise.all([once(broamServer, "close"), once(t3Server, "close")]);
    rmSync(root, { recursive: true, force: true });
  });

  const baseEnv = (extra: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
    PATH: binDir,
    HOME: home,
    ANTHROPIC_BASE_URL: "https://xolotl.example.com/claude",
    ANTHROPIC_AUTH_TOKEN: "xol_shared_key",
    XOLOTL_API_KEY: "xol_shared_key",
    ...extra,
  });

  test("machine-wide setup asks for admin rights once, preserves other hooks byte-for-byte, is idempotent on rerun, and remove takes out only Broam", async () => {
    // Seed existing other hooks: untouched ~/.claude/settings.json, mixed /etc/codex/hooks.json, and mixed Antigravity hooks.json.
    mkdirSync(join(home, ".claude"), { recursive: true });
    const claudeUserBefore = '{\n  "theme":"dark",\n  "hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"keep-claude"}]}]}\n}\n';
    writeFileSync(join(home, ".claude", "settings.json"), claudeUserBefore);

    mkdirSync(join(etcDir, "codex"), { recursive: true });
    const codexSystemBefore = '{\n  "hooks":{\n    "UserPromptSubmit":[{"hooks":[{"type":"command","command":"keep-codex"}]}]\n  }\n}\n';
    writeFileSync(join(etcDir, "codex", "hooks.json"), codexSystemBefore);

    const agyHooksFile = join(antigravityProfileDir(join(home, ".t3", "userdata"), "antigravity"), "config", "hooks.json");
    mkdirSync(join(antigravityProfileDir(join(home, ".t3", "userdata"), "antigravity"), "config"), { recursive: true });
    const agyBefore = '{\n  "other":{"enabled":true,"PreInvocation":[{"type":"command","command":"keep-agy"}]}\n}\n';
    writeFileSync(agyHooksFile, agyBefore);

    const privilegedBatches: PrivilegedOp[][] = [];
    const lines: string[] = [];
    const errors: string[] = [];
    const deps = {
      home,
      etcDir,
      env: baseEnv(),
      hookSourceFile: hookSource,
      createPairingCode: () => "PAIR-1234",
      applyPrivileged: (ops: readonly PrivilegedOp[]) => {
        privilegedBatches.push([...ops]);
        applyPrivilegedOpsDirect(ops, etcDir);
        return true;
      },
      stdout: (line: string) => void lines.push(line),
      stderr: (line: string) => void errors.push(line),
    };

    const code1 = await runSetup([broamUrl, "--no-color"], deps);
    assert.equal(code1, 0, errors.join("\n"));
    assert.equal(privilegedBatches.length, 1, "at most one administrator elevation for both Claude Code and Codex");
    assert.equal(privilegedBatches[0]!.length, 2);

    // Check key was sent as SHA-256 and never raw, and trial question ran with stored token.
    assert.deepEqual(seenJoins[0]!["client-keys"], [{ sha256: sha256("xol_shared_key"), "coding-agents": ["claude-code", "codex"] }]);
    assert.equal(seenTurns.length, 1);
    assert.equal(seenTurns[0]!.body["trial"], true);
    assert.equal(seenTurns[0]!.auth, "Bearer brm_tok_1");

    // Token file is 0600; copied hook is 0755; ~/.claude/settings.json was untouched byte-for-byte.
    const tokenFile = join(home, ".local/state/broam/workspace-token");
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(home, ".claude", "settings.json"), "utf8"), claudeUserBefore);
    assert.equal(existsSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), true);

    const claudeSystemAfter1 = readFileSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json"), "utf8");
    const codexSystemAfter1 = readFileSync(join(etcDir, "codex", "hooks.json"), "utf8");
    const agyAfter1 = readFileSync(agyHooksFile, "utf8");
    const hookYmlAfter1 = readFileSync(join(home, ".config/broam/hook.yml"), "utf8");
    assert.match(codexSystemAfter1, /keep-codex/u);
    assert.match(agyAfter1, /keep-agy/u);
    assert.match(lines.join("\n"), /Claude Code\s+hook installed for the whole machine/u);
    assert.match(lines.join("\n"), /Codex\s+hook installed for the whole machine/u);
    assert.match(lines.join("\n"), /Antigravity\s+hook installed in T3 Code's profile/u);
    assert.match(lines.join("\n"), /Trial question answered by Broam in \d+ ms/u);

    // Running setup a SECOND time changes no hook file, no hook.yml, and makes 0 sudo calls!
    const code2 = await runSetup([broamUrl, "--no-color"], deps);
    assert.equal(code2, 0);
    assert.equal(privilegedBatches.length, 1, "second setup requires zero admin prompts");
    assert.equal(readFileSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json"), "utf8"), claudeSystemAfter1);
    assert.equal(readFileSync(join(etcDir, "codex", "hooks.json"), "utf8"), codexSystemAfter1);
    assert.equal(readFileSync(agyHooksFile, "utf8"), agyAfter1);
    assert.equal(readFileSync(join(home, ".config/broam/hook.yml"), "utf8"), hookYmlAfter1);
    assert.equal(seenTurns.length, 2);
    assert.equal(seenTurns[1]!.auth, "Bearer brm_tok_2");

    // Remove takes out everything Broam wrote in ONE admin prompt and keeps other hooks intact.
    const removeLines: string[] = [];
    const removeCode = await runRemove(["--no-color"], { ...deps, stdout: (line) => void removeLines.push(line) });
    assert.equal(removeCode, 0);
    assert.equal(privilegedBatches.length, 2, "one admin prompt for remove");
    assert.equal(existsSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), false);
    assert.deepEqual(JSON.parse(readFileSync(join(etcDir, "codex", "hooks.json"), "utf8")), JSON.parse(codexSystemBefore));
    assert.deepEqual(JSON.parse(readFileSync(agyHooksFile, "utf8")), JSON.parse(agyBefore));
    assert.equal(readFileSync(join(home, ".claude", "settings.json"), "utf8"), claudeUserBefore);
    assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);
    assert.equal(existsSync(tokenFile), false);
    assert.equal(existsSync(join(home, ".local/share/broam/broam-hook.mjs")), false);

    // Second remove does nothing and requests 0 admin prompts.
    const removeLines2: string[] = [];
    assert.equal(await runRemove(["--no-color"], { ...deps, stdout: (line) => void removeLines2.push(line) }), 0);
    assert.equal(privilegedBatches.length, 2);
    assert.match(removeLines2.join("\n"), /Nothing of Broam was installed here/u);
  });

  test("without administrator rights falls back to each instance's home (including two instances of one agent) and warns about Codex approval", async () => {
    const claude2Home = join(home, "claude-work");
    const codex2Home = join(home, "codex-work");
    mkdirSync(claude2Home, { recursive: true });
    mkdirSync(codex2Home, { recursive: true });
    writeFileSync(join(codex2Home, "config.toml"), 'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\nenv_key = "XOLOTL_API_KEY"\n');
    writeFileSync(
      join(home, ".t3", "userdata", "settings.json"),
      JSON.stringify({
        providerInstances: {
          claudeAgent: { driver: "claudeAgent", enabled: true },
          "claude-work": { driver: "claudeAgent", displayName: "Claude Work", enabled: true, config: { homePath: claude2Home } },
          codex: { driver: "codex", enabled: true },
          "codex-work": { driver: "codex", displayName: "Codex Work", enabled: true, config: { homePath: codex2Home } },
          antigravity: { driver: "antigravity", enabled: true },
          "agy-work": { driver: "antigravity", displayName: "Antigravity Work", enabled: true },
        },
      }),
    );

    const lines: string[] = [];
    let sudoAttempts = 0;
    const deps = {
      home,
      etcDir,
      env: baseEnv(),
      hookSourceFile: hookSource,
      createPairingCode: () => "PAIR-NOADMIN",
      applyPrivileged: () => {
        sudoAttempts++;
        return false;
      },
      stdout: (line: string) => void lines.push(line),
      stderr: (line: string) => void lines.push(line),
    };

    assert.equal(await runSetup([broamUrl, "--no-color"], deps), 0);
    assert.equal(sudoAttempts, 1, "asks at most once before falling back");

    // All six instance locations received hooks.
    assert.equal(existsSync(join(home, ".claude", "settings.json")), true);
    assert.equal(existsSync(join(claude2Home, "settings.json")), true);
    assert.equal(existsSync(join(home, ".codex", "hooks.json")), true);
    assert.equal(existsSync(join(codex2Home, "hooks.json")), true);
    assert.equal(existsSync(join(antigravityProfileDir(join(home, ".t3", "userdata"), "antigravity"), "config", "hooks.json")), true);
    assert.equal(existsSync(join(antigravityProfileDir(join(home, ".t3", "userdata"), "agy-work"), "config", "hooks.json")), true);

    const output = lines.join("\n");
    assert.match(output, /its hook is in ~\/\.claude\/settings\.json\. It works from there too\./u);
    assert.match(output, /Claude Work/u);
    assert.match(output, /Codex skips it until you approve it: start codex, type \/hooks, and trust "broam-hook"\./u);
    assert.match(output, /Codex Work/u);
    assert.match(output, /Antigravity Work/u);

    // Running setup a second time keeps every file byte-for-byte identical.
    const snapshot = [
      join(home, ".claude", "settings.json"),
      join(claude2Home, "settings.json"),
      join(home, ".codex", "hooks.json"),
      join(codex2Home, "hooks.json"),
    ].map((file) => [file, readFileSync(file, "utf8")] as const);
    assert.equal(await runSetup([broamUrl, "--no-color"], deps), 0);
    for (const [file, before] of snapshot) assert.equal(readFileSync(file, "utf8"), before);

    // Remove cleans up all six without needing sudo.
    sudoAttempts = 0;
    assert.equal(await runRemove(["--no-color"], deps), 0);
    assert.equal(sudoAttempts, 0);
    for (const [file] of snapshot) assert.equal(existsSync(file), false);
    assert.equal(existsSync(join(antigravityProfileDir(join(home, ".t3", "userdata"), "agy-work"), "config", "hooks.json")), false);
  });

  test("leaves installation-managed Claude managed-settings.json and Codex config.toml untouched and skips sudo", async () => {
    mkdirSync(join(etcDir, "claude-code"), { recursive: true });
    mkdirSync(join(etcDir, "codex"), { recursive: true });
    const managedClaude = JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "broam-hook begin claude-code", timeout: 10 }] }],
        Stop: [{ hooks: [{ type: "command", command: "broam-hook end claude-code", timeout: 10 }] }],
      },
    });
    const managedCodexToml = 'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\nenv_key = "XOLOTL_API_KEY"\n# hook\ncommand = "broam-hook begin codex"\n';
    writeFileSync(join(etcDir, "claude-code", "managed-settings.json"), managedClaude);
    writeFileSync(join(etcDir, "codex", "config.toml"), managedCodexToml);

    let sudoCalled = 0;
    const lines: string[] = [];
    const code = await runSetup([broamUrl, "--no-color"], {
      home,
      etcDir,
      env: baseEnv(),
      hookSourceFile: hookSource,
      createPairingCode: () => "PAIR-MANAGED",
      applyPrivileged: () => {
        sudoCalled++;
        return true;
      },
      stdout: (line) => void lines.push(line),
      stderr: (line) => void lines.push(line),
    });
    assert.equal(code, 0);
    assert.equal(sudoCalled, 0);
    assert.equal(existsSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), false);
    assert.equal(existsSync(join(etcDir, "codex", "hooks.json")), false);
    assert.equal(readFileSync(join(etcDir, "claude-code", "managed-settings.json"), "utf8"), managedClaude);
    assert.equal(readFileSync(join(etcDir, "codex", "config.toml"), "utf8"), managedCodexToml);
    assert.match(lines.join("\n"), /already managed for the whole machine/u);
  });

  test("each mistake from the brief prints the promised message and changes nothing", async () => {
    const assertNothingWritten = (): void => {
      assert.equal(existsSync(join(home, ".config/broam/hook.yml")), false);
      assert.equal(existsSync(join(home, ".local/state/broam/workspace-token")), false);
      assert.equal(existsSync(join(home, ".local/share/broam/broam-hook.mjs")), false);
    };
    const runFail = async (args: readonly string[], env = baseEnv()): Promise<string> => {
      const errors: string[] = [];
      const code = await runSetup([...args, "--no-color"], {
        home,
        etcDir,
        env,
        hookSourceFile: hookSource,
        createPairingCode: () => "PAIR-ERR",
        applyPrivileged: () => true,
        stdout: () => undefined,
        stderr: (line) => void errors.push(line),
      });
      assert.notEqual(code, 0);
      assertNothingWritten();
      return errors.join("\n");
    };

    // 1. Wrong/unreachable Broam address.
    healthOk = false;
    assert.match(await runFail([broamUrl]), new RegExp(`${broamUrl.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} does not answer\\. Nothing was changed\\.`, "u"));
    healthOk = true;

    // 2. Claude Code does not go through Xolotl.
    const noXolotl = await runFail([broamUrl], baseEnv({ ANTHROPIC_BASE_URL: undefined, ANTHROPIC_AUTH_TOKEN: undefined }));
    assert.match(noXolotl, /Claude Code here does not go through Xolotl, so Broam cannot see what it uses/u);
    assert.match(noXolotl, /https:\/\/wyrd\.foo\/docs\/xolotl\/clients/u);

    // 3. Xolotl does not know the client key (403).
    joinHandler = (_body, response) => void response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unknown-client-key", message: "Xolotl does not know the key that Claude Code and Codex use here." } }));
    assert.match(await runFail([broamUrl]), /Xolotl does not know the key that Claude Code and Codex use here\..*Nothing was changed\./su);

    // 4. Client key already taken by another server (409).
    joinHandler = (_body, response) => void response.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "client-key-taken", message: 'The Xolotl key agents/build-box already belongs to the server "old-box". If that one is gone, remove it on the budget page and run this again.' } }));
    assert.match(await runFail([broamUrl]), /already belongs to the server "old-box".*Nothing was changed\./su);

    // 5. T3 Code server unreachable (422 server-unreachable).
    joinHandler = (_body, response) =>
      void response.writeHead(422, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: {
            code: "server-unreachable",
            message: "Broam cannot reach this T3 Code server.",
            tried: [{ address: "http://build-box:3773", result: "No answer" }],
          },
        }),
      );
    const unreachable = await runFail([broamUrl]);
    assert.match(unreachable, /Broam cannot reach this T3 Code server\. It tried/u);
    assert.match(unreachable, /http:\/\/build-box:3773\s+no answer/u);
    assert.match(unreachable, /t3 serve --lan/u);
    assert.match(unreachable, /--t3-code-url <address>/u);
    assert.match(unreachable, /Nothing was changed\./u);

    // 6. Xolotl unreachable (503).
    joinHandler = (_body, response) => void response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "xolotl-unreachable", message: "Broam cannot reach Xolotl to ask whose key this is. Run the command again when it can." } }));
    assert.match(await runFail([broamUrl]), /Broam cannot reach Xolotl.*Nothing was changed\./su);
  });

  test("reads broam-url from /etc/broam/hook.yml when omitted and populates ca-file from NODE_EXTRA_CA_CERTS", async () => {
    mkdirSync(join(etcDir, "broam"), { recursive: true });
    writeFileSync(join(etcDir, "broam", "hook.yml"), `broam-url: ${broamUrl}\n`);
    const fakeCa = join(root, "root-ca.pem");
    writeFileSync(fakeCa, "not-needed-until-trusted");
    // Use a real PEM cert from Node's default trust store so trust() accepts it cleanly.
    const { getCACertificates } = await import("node:tls");
    writeFileSync(fakeCa, `${getCACertificates("default")[0]!}\n`);

    const code = await runSetup(["--no-color"], {
      home,
      etcDir,
      env: baseEnv({ NODE_EXTRA_CA_CERTS: fakeCa }),
      hookSourceFile: hookSource,
      createPairingCode: () => "PAIR-ETC",
      applyPrivileged: (ops) => {
        applyPrivilegedOpsDirect(ops, etcDir);
        return true;
      },
      stdout: () => undefined,
      stderr: () => undefined,
    });
    assert.equal(code, 0);
    const hookYaml = readFileSync(join(home, ".config/broam/hook.yml"), "utf8");
    assert.match(hookYaml, new RegExp(`broam-url: ${broamUrl.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
    assert.match(hookYaml, new RegExp(`ca-file: ${fakeCa.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"));
  });

  test("upgrading from user-level hooks to machine-wide removes leftover user Broam hooks while preserving sibling hooks", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        theme: "light",
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "keep-user-hook" }] }],
        },
      }),
    );
    const depsBase = {
      home,
      etcDir,
      env: baseEnv(),
      hookSourceFile: hookSource,
      createPairingCode: () => "PAIR-UPGRADE",
      stdout: () => undefined,
      stderr: () => undefined,
    };

    // First setup without admin rights -> installs in user ~/.claude/settings.json and ~/.codex/hooks.json.
    assert.equal(await runSetup([broamUrl, "--no-color"], { ...depsBase, applyPrivileged: () => false }), 0);
    assert.match(readFileSync(join(home, ".claude", "settings.json"), "utf8"), /broam-hook\.mjs/u);
    assert.equal(existsSync(join(home, ".codex", "hooks.json")), true);

    // Second setup WITH admin rights -> installs machine-wide and removes duplicate user-level Broam hooks.
    assert.equal(
      await runSetup([broamUrl, "--no-color"], {
        ...depsBase,
        applyPrivileged: (ops) => {
          applyPrivilegedOpsDirect(ops, etcDir);
          return true;
        },
      }),
      0,
    );
    assert.equal(existsSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json")), true);
    assert.equal(existsSync(join(etcDir, "codex", "hooks.json")), true);
    const userClaudeAfter = readFileSync(join(home, ".claude", "settings.json"), "utf8");
    assert.doesNotMatch(userClaudeAfter, /broam-hook/u);
    assert.match(userClaudeAfter, /keep-user-hook/u);
    assert.equal(existsSync(join(home, ".codex", "hooks.json")), false);
  });

  test("refuses any privileged operation targeting a path outside the fixed system hook allowlist", () => {
    assert.throws(() => applyPrivilegedOpsDirect([{ path: join(etcDir, "passwd"), content: "bad" }], etcDir), /Refusing to modify unexpected system path/u);
    assert.throws(() => applyPrivilegedOpsDirect([{ path: join(etcDir, "claude-code", "managed-settings.json"), content: "{}" }], etcDir), /Refusing to modify unexpected system path/u);
  });
});
