import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { ToolListStandIn } from "../../tests/stand-ins/tool-list.ts";
import {
  discoverClientKeys,
  discoverInstances,
  resolveCodexAuthProgram,
  type DiscoveredInstance,
} from "./discover.ts";
import { runSetup } from "./setup.ts";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function writeExecutable(filePath: string, script: string): void {
  writeFileSync(filePath, script, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function isProcessEnded(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1) {
        const state = stat[closeParen + 2];
        return state === "Z" || state === "X" || state === "x";
      }
    } catch {
      return true;
    }
  }
  return false;
}

async function assertProcessEnded(pid: number, message: string, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isProcessEnded(pid)) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  assert.ok(isProcessEnded(pid), message);
}

describe("client key discovery, --key-file, and secret-safe helper execution", () => {
  let root: string;
  let home: string;
  let etcDir: string;
  let codexHome: string;
  let claudeHome: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "broam-discover-"));
    home = join(root, "home");
    etcDir = join(root, "etc");
    codexHome = join(home, ".codex");
    claudeHome = join(home, ".claude");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(claudeHome, { recursive: true });
    mkdirSync(etcDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const makeCodex = (overrides: Partial<DiscoveredInstance> = {}): DiscoveredInstance => ({
    id: "codex",
    name: "codex",
    agent: "codex",
    installed: true,
    homeDir: codexHome,
    hasCustomHome: false,
    environment: { PATH: process.env["PATH"], HOME: home },
    home,
    ...overrides,
  });

  const makeClaude = (overrides: Partial<DiscoveredInstance> = {}): DiscoveredInstance => ({
    id: "claudeAgent",
    name: "claudeAgent",
    agent: "claude-code",
    installed: true,
    homeDir: claudeHome,
    hasCustomHome: false,
    environment: { PATH: process.env["PATH"], HOME: home },
    home,
    ...overrides,
  });

  const makeAntigravity = (overrides: Partial<DiscoveredInstance> = {}): DiscoveredInstance => ({
    id: "antigravity",
    name: "antigravity",
    agent: "antigravity",
    installed: true,
    homeDir: join(home, ".t3", "userdata", "providers", "antigravity", "profile"),
    hasCustomHome: false,
    environment: { PATH: process.env["PATH"], HOME: home },
    home,
    ...overrides,
  });

  describe("Ruling 1: ordinary single-source paths", () => {
    test("Codex auth helper runs command with args, cwd, env, and timeout_ms directly without a shell", async () => {
      const keyFile = join(root, "xolotl key with spaces.txt");
      writeFileSync(keyFile, "xol_codex_helper_key_1\n", { mode: 0o600 });
      writeFileSync(
        join(codexHome, "config.toml"),
        [
          'model_provider = "xolotl"',
          "[model_providers.xolotl]",
          'base_url = "https://xolotl.example.com/codex/v1"',
          "[model_providers.xolotl.auth]",
          'command = "cat"',
          `args = [${JSON.stringify(keyFile)}]`,
        ].join("\n"),
      );
      const res = await discoverClientKeys({ instances: [makeCodex()], etcDir, home });
      assert.deepEqual(res.issues, []);
      assert.deepEqual(res.keys, [{ sha256: sha256("xol_codex_helper_key_1"), "coding-agents": ["codex"] }]);
      assert.equal(res.byInstance["codex"], sha256("xol_codex_helper_key_1"));

      // Relative command and args resolve against auth.cwd; shell metacharacters stay literal.
      const scriptsDir = join(codexHome, "helpers");
      mkdirSync(scriptsDir, { recursive: true });
      const literalArg = "xol_literal_$(echo_not_shell)";
      writeExecutable(scriptsDir + "/read-key.sh", '#!/bin/sh\nif [ "$CUSTOM_VAR" != "yes" ]; then exit 9; fi\nprintf "%s\\n" "$1"\n');
      writeFileSync(
        join(codexHome, "config.toml"),
        [
          'model_provider = "xolotl"',
          "[model_providers.xolotl]",
          'base_url = "https://xolotl.example.com/codex/v1"',
          "[model_providers.xolotl.auth]",
          'command = "./read-key.sh"',
          `args = [${JSON.stringify(literalArg)}]`,
          'cwd = "helpers"',
          "timeout_ms = 2_000",
        ].join("\n"),
      );
      const res2 = await discoverClientKeys({
        instances: [makeCodex({ environment: { PATH: process.env["PATH"], HOME: home, CUSTOM_VAR: "yes" } })],
        etcDir,
        home,
      });
      assert.deepEqual(res2.issues, []);
      assert.equal(res2.byInstance["codex"], sha256(literalArg));
      assert.equal(resolveCodexAuthProgram("./read-key.sh", scriptsDir), join(scriptsDir, "read-key.sh"));
      assert.equal(resolveCodexAuthProgram("cat", scriptsDir), "cat");
    });

    test("Codex supports env_key and experimental_bearer_token; Claude Code supports settings/managed/env + apiKeyHelper; Antigravity supports HTTPS_PROXY", async () => {
      // Codex env_key & bearer
      writeFileSync(join(codexHome, "config.toml"), 'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\nenv_key = "XOL_KEY"\n');
      assert.equal((await discoverClientKeys({ instances: [makeCodex({ environment: { XOL_KEY: "xol_env" } })], etcDir, home })).byInstance["codex"], sha256("xol_env"));

      writeFileSync(join(codexHome, "config.toml"), 'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\nexperimental_bearer_token = "xol_bearer"\n');
      assert.equal((await discoverClientKeys({ instances: [makeCodex()], etcDir, home })).byInstance["codex"], sha256("xol_bearer"));

      // Claude Code user settings + apiKeyHelper
      writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/claude", H_TOK: "xol_claude_h" }, apiKeyHelper: 'printf "%s" "$H_TOK"' }));
      assert.equal((await discoverClientKeys({ instances: [makeClaude()], etcDir, home })).byInstance["claudeAgent"], sha256("xol_claude_h"));

      // Antigravity HTTPS_PROXY and optional unset
      assert.equal(
        (await discoverClientKeys({ instances: [makeAntigravity({ environment: { HTTPS_PROXY: "https://agy:xol_agy@xolotl.example.com:8318" } })], etcDir, home })).byInstance["antigravity"],
        sha256("xol_agy"),
      );
      const agyUnset = await discoverClientKeys({ instances: [makeAntigravity({ environment: {} })], etcDir, home });
      assert.deepEqual(agyUnset.issues, []);
    });
  });

  describe("Review reproductions and issue #70 deadline enforcement", () => {
    test("Finding 1 (PRRT_kwDOWhdO5M7KT_2M): NUL byte in auth.args never throws uncaught or leaks the value", async () => {
      const secretNul = "SECRET_NUL_VALUE_901";
      writeFileSync(
        join(codexHome, "config.toml"),
        `model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\n[model_providers.xolotl.auth]\ncommand = "cat"\nargs = ["${secretNul}\\u0000tail"]\n`,
      );
      const res = await discoverClientKeys({ instances: [makeCodex()], etcDir, home });
      assert.equal(res.issues.length, 1);
      assert.equal(res.issues[0]!.kind, "helper-failed");
      assert.ok(res.issues[0]!.message.includes(join(codexHome, "config.toml")));
      assert.equal(res.issues[0]!.message.includes(secretNul), false);
    });

    test("Finding 2 (PRRT_kwDOWhdO5M7KT_3P): http_headers + env_http_headers setting Authorization refuses to guess", async () => {
      writeFileSync(
        join(codexHome, "config.toml"),
        [
          'model_provider = "xolotl"',
          "[model_providers.xolotl]",
          'base_url = "https://xolotl.example.com/codex/v1"',
          'http_headers = { Authorization = "Bearer STATIC_SECRET_1" }',
          'env_http_headers = { Authorization = "ENV_HDR_VAR" }',
        ].join("\n"),
      );
      const res = await discoverClientKeys({ instances: [makeCodex({ environment: { ENV_HDR_VAR: "Bearer ENV_SECRET_2" } })], etcDir, home });
      assert.deepEqual(res.keys, []);
      assert.equal(res.issues.length, 1);
      assert.equal(res.issues[0]!.kind, "ambiguous");
      assert.ok(res.issues[0]!.message.includes(join(codexHome, "config.toml")));
      assert.equal(res.issues[0]!.message.includes("STATIC_SECRET_1"), false);
      assert.equal(res.issues[0]!.message.includes("ENV_SECRET_2"), false);
    });

    test("Finding 3 (PRRT_kwDOWhdO5M7KT_4Q, discussion_r5094388842): launchArgs or T3CODE_CODEX_LAUNCH_ARGS overriding auth/provider via -c refuses to guess", async () => {
      const keyFile = join(root, "file-key.txt");
      writeFileSync(keyFile, "xol_from_file");
      writeFileSync(
        join(codexHome, "config.toml"),
        `model_provider = "gateway"\n[model_providers.gateway]\nbase_url = "https://xolotl.example.com/codex/v1"\n[model_providers.gateway.auth]\ncommand = "cat"\nargs = [${JSON.stringify(keyFile)}]\n`,
      );
      const res = await discoverClientKeys({
        instances: [makeCodex({ launchArgs: `-c 'model_providers.gateway.auth.args=["/other/key"]'` })],
        etcDir,
        home,
      });
      assert.deepEqual(res.keys, []);
      assert.equal(res.issues.length, 1);
      assert.equal(res.issues[0]!.kind, "ambiguous");
      assert.match(res.issues[0]!.message, /launch arguments/u);

      // T3CODE_CODEX_LAUNCH_ARGS in host or instance environment also refuses to guess.
      const resEnv = await discoverClientKeys({
        instances: [
          makeCodex({
            environment: {
              PATH: process.env["PATH"],
              HOME: home,
              T3CODE_CODEX_LAUNCH_ARGS: `-c 'model_providers.gateway.auth.args=["/override/key"]'`,
            },
          }),
        ],
        etcDir,
        home,
      });
      assert.deepEqual(resEnv.keys, []);
      assert.equal(resEnv.issues.length, 1);
      assert.equal(resEnv.issues[0]!.kind, "ambiguous");
      assert.match(resEnv.issues[0]!.message, /T3CODE_CODEX_LAUNCH_ARGS/u);

      // Claude --setting-sources also refuses to guess.
      writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/claude", ANTHROPIC_AUTH_TOKEN: "xol_c" } }));
      const resClaude = await discoverClientKeys({
        instances: [makeClaude({ launchArgs: "--setting-sources project" })],
        etcDir,
        home,
      });
      assert.deepEqual(resClaude.keys, []);
      assert.equal(resClaude.issues[0]!.kind, "ambiguous");
    });

    test("Finding 4 (PRRT_kwDOWhdO5M7KT_5I): Codex instance with shadowHomePath refuses to guess", async () => {
      const shadowDir = join(root, "codex-shadow");
      mkdirSync(shadowDir, { recursive: true });
      writeFileSync(join(codexHome, "config.toml"), 'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\nexperimental_bearer_token = "xol_shared"\n');
      const res = await discoverClientKeys({ instances: [makeCodex({ shadowHomeDir: shadowDir })], etcDir, home });
      assert.deepEqual(res.keys, []);
      assert.equal(res.issues.length, 1);
      assert.equal(res.issues[0]!.kind, "ambiguous");
      assert.match(res.issues[0]!.message, /shadow home/u);

      // discoverInstances populates shadowHomeDir from T3 Code settings.json.
      const stateDir = join(home, ".t3", "userdata");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "settings.json"), "{}");
      writeFileSync(join(stateDir, "settings.json"), JSON.stringify({ providerInstances: { codex: { driver: "codex", enabled: true, config: { shadowHomePath: shadowDir } } } }));
      const found = discoverInstances({ home, stateDir, env: { HOME: home }, hasCommand: () => true }).find((i) => i.id === "codex");
      assert.equal(found?.shadowHomeDir, shadowDir);
    });

    test("Finding 5 (PRRT_kwDOWhdO5M7KT_6D): duplicate key in TOML is rejected by smol-toml with file and line only (never leaking keys)", async () => {
      const dupSecretA = "SECRET_DUP_FIRST_111";
      const dupSecretB = "SECRET_DUP_SECOND_222";
      writeFileSync(
        join(codexHome, "config.toml"),
        [
          'model_provider = "xolotl"',
          "[model_providers.xolotl]",
          'base_url = "https://xolotl.example.com/codex/v1"',
          `experimental_bearer_token = "${dupSecretA}"`,
          `experimental_bearer_token = "${dupSecretB}"`,
        ].join("\n"),
      );
      const res = await discoverClientKeys({ instances: [makeCodex()], etcDir, home });
      assert.deepEqual(res.keys, []);
      assert.equal(res.issues.length, 1);
      assert.equal(res.issues[0]!.kind, "invalid-file");
      assert.match(res.issues[0]!.message, /could not be parsed as TOML \(line 5\)/u);
      assert.ok(res.issues[0]!.message.includes(join(codexHome, "config.toml")));
      assert.equal(res.issues[0]!.message.includes(dupSecretA), false);
      assert.equal(res.issues[0]!.message.includes(dupSecretB), false);
    });

    test("Issue #70: helper that traps SIGTERM and delays shutdown is killed promptly at timeout_ms and reaped", async () => {
      const pidFile = join(root, "slow.pid");
      const helper = join(root, "trap-term.sh");
      writeExecutable(
        helper,
        `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\ntrap 'sleep 2; exit 0' TERM\nsleep 5\necho SECRET_SHOULD_NOT_APPEAR\n`,
      );
      writeFileSync(
        join(codexHome, "config.toml"),
        `model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\n[model_providers.xolotl.auth]\ncommand = ${JSON.stringify(helper)}\ntimeout_ms = 120\n`,
      );
      const started = Date.now();
      const res = await discoverClientKeys({ instances: [makeCodex()], etcDir, home });
      const elapsed = Date.now() - started;

      assert.equal(res.issues.length, 1);
      assert.equal(res.issues[0]!.kind, "helper-failed");
      assert.match(res.issues[0]!.message, /timed out after 120 ms/u);
      assert.equal(res.issues[0]!.message.includes("SECRET_SHOULD_NOT_APPEAR"), false);
      assert.ok(elapsed < 600, `expected prompt deadline return (<600ms), got ${elapsed}ms`);

      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        await assertProcessEnded(pid, "helper process should be dead and reaped");
      }
    });

    test("Issue #70 / discussion_r5094378469: helper exiting while background child holds stdout settles promptly, keeps printed output, and kills left-behind child", async () => {
      // Case A: helper prints nothing, spawns background sleep holding stdout, and exits 0.
      const orphanPidEmpty = join(root, "orphan-empty.pid");
      writeFileSync(
        join(codexHome, "config.toml"),
        `model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\n[model_providers.xolotl.auth]\ncommand = "/bin/sh"\nargs = ["-c", ${JSON.stringify(`sleep 2 & echo $! > ${JSON.stringify(orphanPidEmpty)}; exit 0`)}]\ntimeout_ms = 120\n`,
      );
      const t0 = Date.now();
      const emptyRes = await discoverClientKeys({ instances: [makeCodex()], etcDir, home });
      const elapsedEmpty = Date.now() - t0;
      assert.equal(emptyRes.issues.length, 1);
      assert.equal(emptyRes.issues[0]!.kind, "helper-failed");
      assert.match(emptyRes.issues[0]!.message, /returned no key/u);
      assert.ok(elapsedEmpty < 600, `expected prompt return (<600ms), got ${elapsedEmpty}ms`);
      assert.ok(existsSync(orphanPidEmpty), "expected helper to record orphan pid");
      await assertProcessEnded(Number(readFileSync(orphanPidEmpty, "utf8").trim()), "background child left by helper should be killed");

      // Case B: helper prints a key, spawns background sleep holding stdout, and exits 0 -> keeps key and kills child.
      const orphanPidKey = join(root, "orphan-key.pid");
      writeFileSync(
        join(codexHome, "config.toml"),
        `model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/codex/v1"\n[model_providers.xolotl.auth]\ncommand = "/bin/sh"\nargs = ["-c", ${JSON.stringify(`echo xol_from_exited_helper; sleep 2 & echo $! > ${JSON.stringify(orphanPidKey)}; exit 0`)}]\ntimeout_ms = 120\n`,
      );
      const t1 = Date.now();
      const keyRes = await discoverClientKeys({ instances: [makeCodex()], etcDir, home });
      const elapsedKey = Date.now() - t1;
      assert.deepEqual(keyRes.issues, []);
      assert.equal(keyRes.byInstance["codex"], sha256("xol_from_exited_helper"));
      assert.ok(elapsedKey < 600, `expected prompt return (<600ms), got ${elapsedKey}ms`);
      assert.ok(existsSync(orphanPidKey), "expected helper to record orphan pid");
      await assertProcessEnded(Number(readFileSync(orphanPidKey, "utf8").trim()), "background child left by helper should be killed");
    });

    test("Ruling 2 (discussion_r5094378342): missing global gateway names where setup looked, mentions project-level settings, and offers --key-file and prompt", async () => {
      // Neither Claude Code nor Codex has a gateway in user/managed config or env (e.g. only in project .claude/settings.local.json).
      const res = await discoverClientKeys({ instances: [makeClaude(), makeCodex()], etcDir, home });
      assert.equal(res.issues.length, 2);
      const claudeIssue = res.issues.find((i) => i.instanceId === "claudeAgent")!;
      const codexIssue = res.issues.find((i) => i.instanceId === "codex")!;
      assert.equal(claudeIssue.kind, "no-gateway");
      assert.ok(claudeIssue.message.includes(join(claudeHome, "settings.json")));
      assert.match(claudeIssue.message, /Project-level settings/u);
      assert.equal(claudeIssue.message.includes("does not go through Xolotl"), false);
      assert.equal(codexIssue.kind, "no-gateway");
      assert.ok(codexIssue.message.includes(join(codexHome, "config.toml")));
      assert.match(codexIssue.message, /Project-level settings/u);
      assert.equal(codexIssue.message.includes("does not go through Xolotl"), false);

      // In runSetup: offers --key-file and prompt instead of aborting with "does not go through Xolotl".
      const stateDir = join(home, ".t3", "userdata");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "settings.json"), "{}");
      const mockFetch = (async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith("/healthz")) return new Response("ok", { status: 200 });
        const body = JSON.parse(String(init?.body)) as { "client-keys": { sha256: string }[] };
        return new Response(
          JSON.stringify({
            "broam-version": "0.1.0",
            workspace: { id: "env-1", name: "build-box" },
            address: "http://127.0.0.1:3773",
            "client-keys": body["client-keys"].map((k) => ({ sha256: k.sha256, "client-id": "agents/project-local" })),
            held: true,
            "limits-set": false,
            token: "brm_test_token_local",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const errNoKey: string[] = [];
      const base = {
        home,
        env: { PATH: process.env["PATH"], HOME: home },
        systemRoot: root,
        isInteractive: false,
        fetchImpl: mockFetch,
        discoverServer: async () => ({ baseDir: join(home, ".t3"), stateDir, origin: "http://127.0.0.1:3773", host: "127.0.0.1", port: 3773, id: "env-1", name: "build-box", serverVersion: "0.1.18" }),
        discoverInstancesFn: () => [makeClaude()],
        createPairingCode: () => "pair-code",
        openToolList: new ToolListStandIn(stateDir).open,
        runTrialCommand: async () => ({ ok: true, elapsedMs: 5 }),
      };
      assert.equal(await runSetup(["https://broam.example.com", "--user", "--no-color"], { ...base, stderr: (l) => errNoKey.push(l) }), 1);
      assert.ok(errNoKey.some((l) => l.includes("--key-file claudeAgent=")));
      assert.ok(errNoKey.some((l) => l.includes("Project-level settings")));
      assert.equal(errNoKey.some((l) => l.includes("does not go through Xolotl")), false);

      // Prompt supplies the project-local Claude key and joins cleanly!
      const outPrompt: string[] = [];
      assert.equal(
        await runSetup(["https://broam.example.com", "--user", "--no-color"], {
          ...base,
          isInteractive: true,
          promptForKey: async () => "xol_project_local_key",
          stdout: (l) => outPrompt.push(l),
          stderr: () => {},
        }),
        0,
      );
      assert.ok(outPrompt.some((l) => l.includes("Claude Code uses the Xolotl key agents/project-local")));
    });
  });

  describe("Ruling 2 & 3: ambiguity diagnostics, --key-file, hidden prompt, partial continuation, and per-instance Xolotl client display", () => {
    test("refuses to guess on Codex profiles/two layers and Claude two-layer/two-key conflicts; never leaks helper stdout/stderr", async () => {
      // Codex profile
      writeFileSync(join(codexHome, "config.toml"), 'profile = "work"\n[profiles.work]\nmodel_provider = "xolotl"\n');
      assert.equal((await discoverClientKeys({ instances: [makeCodex()], etcDir, home })).issues[0]!.kind, "ambiguous");

      // Two Codex config files
      mkdirSync(join(etcDir, "codex"), { recursive: true });
      writeFileSync(join(etcDir, "codex", "config.toml"), 'model_provider = "a"\n');
      writeFileSync(join(codexHome, "config.toml"), 'model_provider = "b"\n');
      assert.match((await discoverClientKeys({ instances: [makeCodex()], etcDir, home })).issues[0]!.message, /both set provider configuration/u);
      rmSync(join(etcDir, "codex", "config.toml"));

      // Claude two different keys (settings.json + ambient env)
      writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/claude", ANTHROPIC_AUTH_TOKEN: "key_a" } }));
      const claudeConflict = await discoverClientKeys({
        instances: [makeClaude({ environment: { ANTHROPIC_API_KEY: "key_b" } })],
        etcDir,
        home,
      });
      assert.equal(claudeConflict.issues[0]!.kind, "ambiguous");
      assert.equal(claudeConflict.issues[0]!.message.includes("key_a"), false);
      assert.equal(claudeConflict.issues[0]!.message.includes("key_b"), false);

      // Helper failure with secrets on stdout & stderr never leaks them
      const secretOut = "SECRET_HELPER_OUT_333";
      const secretErr = "SECRET_HELPER_ERR_444";
      writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/claude" }, apiKeyHelper: `echo ${secretOut}; echo ${secretErr} >&2; exit 19` }));
      const failClaude = await discoverClientKeys({ instances: [makeClaude()], etcDir, home });
      assert.match(failClaude.issues[0]!.message, /exit code 19/u);
      assert.equal(failClaude.issues[0]!.message.includes(secretOut), false);
      assert.equal(failClaude.issues[0]!.message.includes(secretErr), false);
    });

    test("runSetup continues for known instances when one is ambiguous, accepts private --key-file and hidden prompt, rejects 0644 --key-file, and names each instance's Xolotl client", async () => {
      const stateDir = join(home, ".t3", "userdata");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "settings.json"), "{}");
      writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/claude", ANTHROPIC_AUTH_TOKEN: "xol_claude_key" } }));
      // Codex is ambiguous (uses a profile)
      writeFileSync(join(codexHome, "config.toml"), 'profile = "work"\n[profiles.work]\nmodel_provider = "xolotl"\n');

      const seenJoinBodies: Record<string, unknown>[] = [];
      const mockFetch = (async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith("/healthz")) return new Response("ok", { status: 200 });
        const body = JSON.parse(String(init?.body)) as { "client-keys": { sha256: string }[] };
        seenJoinBodies.push(body as unknown as Record<string, unknown>);
        const clientKeys = body["client-keys"].map((k) => ({
          sha256: k.sha256,
          "client-id": k.sha256 === sha256("xol_claude_key") ? "agents/claude-box" : "agents/codex-box",
        }));
        return new Response(
          JSON.stringify({
            "broam-version": "0.1.0",
            workspace: { id: "env-1", name: "build-box" },
            address: "http://127.0.0.1:3773",
            "client-keys": clientKeys,
            held: true,
            "limits-set": false,
            token: "brm_test_token_1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const baseDeps = () => ({
        home,
        env: { PATH: process.env["PATH"], HOME: home },
        systemRoot: root,
        isInteractive: false,
        fetchImpl: mockFetch,
        discoverServer: async () => ({ baseDir: join(home, ".t3"), stateDir, origin: "http://127.0.0.1:3773", host: "127.0.0.1", port: 3773, id: "env-1", name: "build-box", serverVersion: "0.1.18" }),
        discoverInstancesFn: () => [makeClaude(), makeCodex()],
        createPairingCode: () => "pair-code",
        openToolList: new ToolListStandIn(stateDir).open,
        runTrialCommand: async () => ({ ok: true, elapsedMs: 5 }),
      });

      // 1. Non-interactive without --key-file: warns for Codex and continues for Claude Code!
      const out1: string[] = [];
      const err1: string[] = [];
      assert.equal(await runSetup(["https://broam.example.com", "--user", "--no-color"], { ...baseDeps(), stdout: (l) => out1.push(l), stderr: (l) => err1.push(l) }), 0);
      assert.ok(err1.some((l) => l.includes("--key-file codex=")));
      assert.ok(out1.some((l) => l.includes("Claude Code uses the Xolotl key agents/claude-box")));
      assert.ok(out1.some((l) => l.includes("Codex") && l.includes("skipped")));

      // 2. --key-file with mode 0644 is refused!
      const looseKey = join(root, "loose.key");
      writeFileSync(looseKey, "xol_codex_key\n", { mode: 0o644 });
      chmodSync(looseKey, 0o644);
      const errLoose: string[] = [];
      assert.equal(await runSetup(["https://broam.example.com", "--user", "--no-color", `--key-file=codex=${looseKey}`], { ...baseDeps(), stderr: (l) => errLoose.push(l) }), 1);
      assert.ok(errLoose.some((l) => l.includes("readable only by you")));

      // 2b. Installers from before `--key-file '*=<path>'` call setup with a made-up name and read from this answer which instances Broam counts
      // (https://github.com/wyrd-company/broam/issues/118). So its words, the order and the exit code stay for them.
      const errUnknown: string[] = [];
      assert.equal(await runSetup(["https://broam.example.com", "--no-color", "--key-file=which=/dev/null"], { ...baseDeps(), stderr: (l) => errUnknown.push(l) }), 2);
      assert.deepEqual(errUnknown, ['✗ Unknown provider instance "which" for --key-file. Installed: claudeAgent, codex. Nothing was changed.']);

      // 3. --key-file with mode 0600 succeeds and prints BOTH per-instance Xolotl client names!
      const privateKey = join(root, "private.key");
      writeFileSync(privateKey, "xol_codex_key\n", { mode: 0o600 });
      chmodSync(privateKey, 0o600);
      const out3: string[] = [];
      assert.equal(await runSetup(["https://broam.example.com", "--user", "--no-color", `--key-file=codex=${privateKey}`], { ...baseDeps(), stdout: (l) => out3.push(l) }), 0);
      assert.ok(out3.some((l) => l.includes("Claude Code uses the Xolotl key agents/claude-box")));
      assert.ok(out3.some((l) => l.includes("Codex uses the Xolotl key agents/codex-box")));

      // 3b. One file for every instance, whatever the machine has. A file of an instance's own goes before it, in either order.
      const [sharedKey, codexKey] = ["shared", "codex-own"].map((name) => {
        const file = join(root, `${name}.key`);
        writeFileSync(file, `xol_${name}\n`, { mode: 0o600 });
        return file;
      });
      const joinedWith = async (...keyFiles: readonly string[]): Promise<unknown> => {
        seenJoinBodies.splice(0);
        assert.equal(await runSetup(["https://broam.example.com", "--user", "--no-color", ...keyFiles.map((one) => `--key-file=${one}`)], { ...baseDeps(), stdout: () => {}, stderr: () => {} }), 0);
        return seenJoinBodies[0]!["client-keys"];
      };
      const key = (name: string, ...agents: readonly string[]) => ({ sha256: sha256(`xol_${name}`), "coding-agents": agents });
      assert.deepEqual(await joinedWith(`*=${sharedKey}`), [key("shared", "claude-code", "codex")]);
      for (const order of [[`*=${sharedKey}`, `codex=${codexKey}`], [`codex=${codexKey}`, `*=${sharedKey}`]]) {
        assert.deepEqual(await joinedWith(...order), [key("shared", "claude-code"), key("codex-own", "codex")]);
      }
      const errAll: string[] = [];
      assert.equal(await runSetup(["https://broam.example.com", "--no-color", `--key-file=*=${looseKey}`], { ...baseDeps(), stderr: (l) => errAll.push(l) }), 1);
      assert.ok(errAll.some((l) => l.includes("readable only by you")));

      // 4. Interactive hidden prompt resolves Codex without --key-file!
      const out4: string[] = [];
      assert.equal(
        await runSetup(["https://broam.example.com", "--user", "--no-color"], {
          ...baseDeps(),
          isInteractive: true,
          promptForKey: async (inst) => (inst.id === "codex" ? "xol_codex_key" : null),
          stdout: (l) => out4.push(l),
          stderr: () => {},
        }),
        0,
      );
      assert.ok(out4.some((l) => l.includes("Codex uses the Xolotl key agents/codex-box")));
    });
  });
});
