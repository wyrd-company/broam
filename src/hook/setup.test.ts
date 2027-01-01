import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { rootCertificates } from "node:tls";

import { ToolListStandIn } from "../../tests/stand-ins/tool-list.ts";
import { antigravityProfileDir, discoverClientKeys, discoverInstances, parseCodexToml, type DiscoveredInstance } from "./discover.ts";
import { ANTIGRAVITY_GROUP, formatSystemHookJson, hasBroamAntigravityHook, hasBroamPromptAndStopHooks, hookDigestForBytes, hookFilenameForBytes, TOOLS_LAUNCHER, toolsLauncher } from "./files.ts";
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
    setJoinHandler: (fn) => { joinHandler = fn; },
    setToken: (next) => { token = next; },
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
  let fakeHookBytes: Buffer;
  let fakeHookName: string;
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
    fakeHookSrc = join(root, "hook-v1.mjs");
    fakeHookBytes = Buffer.from("#!/usr/bin/env node\n// fake bundled hook v1\n", "utf8");
    fakeHookName = hookFilenameForBytes(fakeHookBytes);
    writeFileSync(fakeHookSrc, fakeHookBytes, { mode: 0o755 });
    broam = await startMockBroam();
  });

  afterEach(async () => {
    await broam.close();
    rmSync(root, { recursive: true, force: true });
  });

  function setupWorkspaceFixtures(options: { readonly twoClaude?: boolean; readonly existingHooks?: boolean } = {}) {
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
      providerInstances["claude-work"] = { driver: "claudeAgent", displayName: "Claude Work", enabled: true, config: { homePath: claudeWorkHome } };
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
      openToolList: ({ stateDir: there }) => new ToolListStandIn(there).open(),
      ...(options.realTrial ? {} : { runTrialCommand: () => ({ ok: true, elapsedMs: 12 }) }),
      ...overrides,
    };
  }

  test("pipes administrator bytes from memory, derives content-addressed hook filename via sha256sum, and uses create-only ln (Round 3 Ruling 1)", () => {
    const nonRoot = buildPrivilegedInvocation(PRIVILEGED_INSTALL_SCRIPT, { isRoot: false, isInteractive: true });
    assert.equal(nonRoot.cmd, "sudo");
    assert.deepEqual(nonRoot.args.slice(0, 3), ["/bin/sh", "-eu", "-c"]);
    assert.equal(nonRoot.args.length, 4);

    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/sha256sum"));
    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/ln \"$tmp\" \"$dest\""));
    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/ln \"$tmp\" /etc/claude-code/managed-settings.d/broam.json"));
    assert.ok(PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/ln \"$tmp\" /etc/codex/hooks.json"));
    assert.ok(!PRIVILEGED_INSTALL_SCRIPT.includes("/usr/bin/mv -f \"$tmp\" /usr/local/lib/broam"));

    assert.ok(PRIVILEGED_REMOVE_SCRIPT.includes("/usr/bin/sha256sum"));
    assert.ok(PRIVILEGED_REMOVE_SCRIPT.includes("/usr/bin/cmp -s - /etc/claude-code/managed-settings.d/broam.json"));
    assert.ok(PRIVILEGED_REMOVE_SCRIPT.includes("/usr/bin/cmp -s - /etc/codex/hooks.json"));
  });

  test("never overwrites or deletes an administrator-maintained file at /usr/local/lib/broam/broam-hook.mjs or an edited content-addressed hook file (r5090321934)", async () => {
    setupWorkspaceFixtures();
    const sysHookDir = join(systemRoot, "usr", "local", "lib", "broam");
    mkdirSync(sysHookDir, { recursive: true, mode: 0o755 });

    // Reproduction part 1: benign admin-maintained file at /usr/local/lib/broam/broam-hook.mjs
    const benignPath = join(sysHookDir, "broam-hook.mjs");
    const benignContent = "#!/usr/bin/env node\n// admin-maintained script\n";
    writeFileSync(benignPath, benignContent, { mode: 0o755 });

    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps()), 0);
    // Benign file untouched; our content-addressed file created beside it!
    assert.equal(readFileSync(benignPath, "utf8"), benignContent);
    const installedSysHook = join(sysHookDir, fakeHookName);
    assert.equal(existsSync(installedSysHook), true);
    assert.equal(readFileSync(installedSysHook).equals(fakeHookBytes), true);

    // Reproduction part 2: edit the installed content-addressed hook file by hand, then run remove!
    const editedContent = `${fakeHookBytes.toString("utf8")}// hand-edited by admin\n`;
    writeFileSync(installedSysHook, editedContent, { mode: 0o755 });
    const rmOut: string[] = [];
    assert.equal(await runRemove(["--no-color"], makeDeps({ stdout: (l) => rmOut.push(l) })), 0);
    // BOTH the edited content-addressed file AND benign broam-hook.mjs MUST stay and be named!
    assert.equal(readFileSync(installedSysHook, "utf8"), editedContent);
    assert.equal(readFileSync(benignPath, "utf8"), benignContent);
    assert.ok(rmOut.some((l) => l.includes("Kept") && l.includes(installedSysHook)), rmOut.join("\n"));
    assert.ok(rmOut.some((l) => l.includes("Kept") && l.includes(benignPath)), rmOut.join("\n"));

    // Clean up edited file; verify upgrade from v1 to v2 creates v2 file, updates configs, and NEVER deletes v1 (Round 4 Ruling 2)!
    rmSync(installedSysHook);
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps()), 0);
    assert.equal(existsSync(installedSysHook), true);

    const v2Src = join(root, "hook-v2.mjs");
    const v2Bytes = Buffer.from("#!/usr/bin/env node\n// fake bundled hook v2\n", "utf8");
    const v2Name = hookFilenameForBytes(v2Bytes);
    writeFileSync(v2Src, v2Bytes, { mode: 0o755 });

    // Exact Round 4 reproduction (discussion_r5090532409): disable Codex in T3 Code before upgrading Claude Code!
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({ providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: true }, codex: { driver: "codex", enabled: false }, antigravity: { driver: "antigravity", enabled: true } } }, null, 2),
    );
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ hookSourceFile: v2Src })), 0);
    const v2SysHook = join(sysHookDir, v2Name);
    assert.equal(existsSync(v2SysHook), true, "v2 system hook file must be created");
    assert.equal(existsSync(installedSysHook), true, "setup MUST NEVER delete v1 system hook file (Codex still points to it)");
    assert.equal(readFileSync(benignPath, "utf8"), benignContent, "benign admin file must STILL be untouched");
    assert.ok(readFileSync(join(etcDir, "claude-code", "managed-settings.d", "broam.json"), "utf8").includes(v2Name));
    assert.ok(readFileSync(join(etcDir, "codex", "hooks.json"), "utf8").includes(fakeHookName), "skipped Codex config stays pointing at v1");

    // If an admin edited /etc/codex/hooks.json (adding a sibling hook) while it still references v1,
    // remove MUST keep BOTH /etc/codex/hooks.json AND v1 (so Codex keeps working), while deleting unreferenced v2!
    const sysCodexFile = join(etcDir, "codex", "hooks.json");
    const codexData = JSON.parse(readFileSync(sysCodexFile, "utf8")) as { hooks: Record<string, unknown> };
    codexData.hooks["PreToolUse"] = [{ hooks: [{ type: "command", command: "echo admin-pre-hook SECRET_ADMIN_ARG_771" }] }];
    writeFileSync(sysCodexFile, `${JSON.stringify(codexData, null, 2)}\n`);

    const rmKeepOut: string[] = [];
    assert.equal(await runRemove(["--no-color"], makeDeps({ stdout: (l) => rmKeepOut.push(l) })), 0);
    assert.equal(existsSync(sysCodexFile), true, "edited /etc/codex/hooks.json must stay");
    assert.equal(existsSync(installedSysHook), true, "v1 system hook still referenced by /etc/codex/hooks.json must stay");
    assert.equal(existsSync(v2SysHook), false, "unreferenced v2 system hook must be removed");
    assert.equal(readFileSync(benignPath, "utf8"), benignContent);
    const rmKeepText = rmKeepOut.join("\n");
    assert.ok(!rmKeepText.includes("SECRET_ADMIN_ARG_771"), `admin command leaked: ${rmKeepText}`);
    assert.ok(rmKeepText.includes("Kept") && rmKeepText.includes(fakeHookName), rmKeepText);
    assert.ok(rmKeepText.includes(`${sysCodexFile}, Codex, UserPromptSubmit`), rmKeepText);

    // Once /etc/codex/hooks.json is gone, remove deletes the now-unreferenced v1 system hook cleanly while benign stays!
    rmSync(sysCodexFile);
    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(existsSync(installedSysHook), false);
    assert.equal(readFileSync(benignPath, "utf8"), benignContent);
  });

  test("same content-addressed create-only and edit-preserving remove rule applies in user data folder (Round 3 Ruling 1)", async () => {
    setupWorkspaceFixtures();
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);

    const dataDir = join(home, ".local", "share", "broam");
    const userHookV1 = join(dataDir, fakeHookName);
    assert.equal(existsSync(userHookV1), true);

    // Edit user hook file by hand: remove must leave it untouched and name it!
    const edited = `${fakeHookBytes.toString("utf8")}// user edited\n`;
    writeFileSync(userHookV1, edited);
    const rmOut: string[] = [];
    assert.equal(await runRemove(["--no-color"], makeDeps({ stdout: (l) => rmOut.push(l) })), 0);
    assert.equal(readFileSync(userHookV1, "utf8"), edited);
    assert.ok(rmOut.some((l) => l.includes("Kept") && l.includes(fakeHookName)), rmOut.join("\n"));

    // Setup refuses to overwrite a mismatched existing content-addressed file at the same name!
    const errLines: string[] = [];
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => errLines.push(l) })), 1);
    assert.ok(errLines.some((l) => l.includes("will not be overwritten")), errLines.join("\n"));
    assert.equal(readFileSync(userHookV1, "utf8"), edited);
  });

  test("never prints retained command text/secrets, keeps referenced hook files so custom entries keep working, and never prints credentials in addresses or trial commands (discussion_r5090532214, Round 4 Rulings 1 & 2)", async () => {
    const { claudeHome } = setupWorkspaceFixtures();
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);

    // Exact Round 4 reproduction (discussion_r5090532214): wrap installed hook with env + private value!
    const secretVal = "PRIVATE_WRAPPER_SECRET_4123";
    const settingsFile = join(claudeHome, "settings.json");
    const installedPath = join(home, ".local/share/broam", fakeHookName);
    const independent = "/usr/local/bin/broam-hook begin claude-code";
    const printfCmd = `printf '%s %s %s' ${installedPath} begin claude-code`;
    const statCmd = `stat ${installedPath}`;
    const wrappedCmd = `env MY_SECRET=${secretVal} node ${installedPath} begin claude-code`;

    const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as { hooks: { UserPromptSubmit: { hooks: { type: string; command: string; timeout?: number }[] }[] } };
    parsed.hooks.UserPromptSubmit.unshift(
      { hooks: [{ type: "command", command: independent, timeout: 10 }] },
      { hooks: [{ type: "command", command: printfCmd, timeout: 10 }] },
      { hooks: [{ type: "command", command: statCmd, timeout: 10 }] },
      { hooks: [{ type: "command", command: wrappedCmd, timeout: 10 }] },
    );
    writeFileSync(settingsFile, `${JSON.stringify(parsed, null, 2)}\n`);

    const rmOut: string[] = [];
    const rmErr: string[] = [];
    assert.equal(await runRemove(["--no-color"], makeDeps({ stdout: (l) => rmOut.push(l), stderr: (l) => rmErr.push(l) })), 0);
    const after = readFileSync(settingsFile, "utf8");
    assert.ok(after.includes(independent), "independent Broam hook must stay");
    assert.ok(after.includes(printfCmd), "printf command must stay");
    assert.ok(after.includes(statCmd), "stat command must stay");
    assert.ok(after.includes(wrappedCmd), "user-wrapped command is theirs and must stay");

    // Ruling 2: because a retained config still mentions installedPath, the hook file MUST STAY so the entry keeps working!
    assert.equal(existsSync(installedPath), true, "referenced content-addressed hook file must stay");

    // Ruling 1: stdout/stderr MUST name the kept file and entry (file, agent, event) and NEVER print command text or private values!
    const allOut = `${rmOut.join("\n")}\n${rmErr.join("\n")}`;
    assert.ok(!allOut.includes(secretVal), `private wrapper secret leaked: ${allOut}`);
    assert.ok(!allOut.includes("env MY_SECRET"), `command text leaked: ${allOut}`);
    assert.ok(!allOut.includes("printf"), `command text leaked: ${allOut}`);
    assert.ok(allOut.includes("Kept") && allOut.includes(fakeHookName), allOut);
    assert.ok(allOut.includes("~/.claude/settings.json, Claude Code, UserPromptSubmit"), allOut);

    // Also verify credentialed URL passed to setup never echoes credentials, and trial error never echoes command line!
    const urlOut: string[] = [];
    const urlErr: string[] = [];
    assert.equal(await runSetup(["https://alice:SUPER_SECRET_PASS_8812@broam.example.com", "--no-color"], makeDeps({ stdout: (l) => urlOut.push(l), stderr: (l) => urlErr.push(l) })), 2);
    const urlAll = `${urlOut.join("\n")}\n${urlErr.join("\n")}`;
    assert.ok(!urlAll.includes("SUPER_SECRET_PASS_8812") && !urlAll.includes("alice"), `credentials leaked: ${urlAll}`);

    const trialErr: string[] = [];
    assert.equal(
      await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => trialErr.push(l), runTrialCommand: () => ({ ok: false, elapsedMs: 5, error: "exited 1" }) })),
      1,
    );
    assert.ok(!trialErr.join("\n").includes(fakeHookName), `trial error must not echo command line: ${trialErr.join("\n")}`);
  });

  test("recovers cleanly from late ENOSPC during digest narrowing after hook.yml is updated (r5090316435)", async () => {
    setupWorkspaceFixtures();
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);
    const hookYmlPath = join(home, ".config/broam/hook.yml");
    const digestPath = join(home, ".local/share/broam/setup-token.sha256");
    assert.equal(readFileSync(digestPath, "utf8").trim(), sha256("brm_test_workspace_token_1"));

    // Simulate second join returning a new token where the disk hosting setup-token.sha256 fills
    // RIGHT AFTER hook.yml is replaced (during Step C narrowing)!
    broam.setToken("brm_test_workspace_token_2");
    let failNextWrite = false;
    const errLines: string[] = [];
    const failedCode = await runSetup([broam.url, "--user", "--no-color"], makeDeps({
      stderr: (l) => errLines.push(l),
      onStep: (step) => {
        if (step === "user:hook-yml") failNextWrite = true;
      },
      writeSyncImpl: ((fd: number, buf: Uint8Array, offset?: number, length?: number, position?: number | null) => {
        if (failNextWrite) {
          const e = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
          e.code = "ENOSPC";
          throw e;
        }
        return writeSync(fd, buf, offset, length, position);
      }) as typeof writeSync,
    }));
    assert.equal(failedCode, 1);
    assert.ok(readFileSync(hookYmlPath, "utf8").includes("brm_test_workspace_token_2"));
    // Both old and new digests are recorded in setup-token.sha256!
    const digestsAfterCrash = readFileSync(digestPath, "utf8").trim().split("\n");
    assert.ok(digestsAfterCrash.includes(sha256("brm_test_workspace_token_1")));
    assert.ok(digestsAfterCrash.includes(sha256("brm_test_workspace_token_2")));

    // Clear the disk and retry setup with token 3: MUST recognize hook.yml as ours, finish, narrow digest, and trial token 3!
    broam.setToken("brm_test_workspace_token_3");
    let trialed = false;
    assert.equal(
      await runSetup([broam.url, "--user", "--no-color"], makeDeps({
        runTrialCommand: () => {
          trialed = true;
          return { ok: true, elapsedMs: 10 };
        },
      })),
      0,
    );
    assert.equal(trialed, true);
    assert.ok(readFileSync(hookYmlPath, "utf8").includes("brm_test_workspace_token_3"));
    assert.equal(readFileSync(digestPath, "utf8").trim(), sha256("brm_test_workspace_token_3"));
  });

  test("step-by-step crash recovery: stopping right after EVERY step of fresh setup, upgrade setup, and remove recovers cleanly on retry without losing user data (Round 3 Ruling 3)", async () => {
    const createRichWorkspace = (baseRoot: string) => {
      const h = join(baseRoot, "home");
      const sr = join(baseRoot, "sysroot");
      const sd = join(h, ".t3", "userdata");
      mkdirSync(join(h, ".claude"), { recursive: true });
      mkdirSync(join(h, ".codex"), { recursive: true });
      mkdirSync(join(h, ".config", "broam"), { recursive: true });
      mkdirSync(join(sr, "etc"), { recursive: true });
      mkdirSync(join(sr, "usr", "local", "lib"), { recursive: true });
      const agyDir = join(antigravityProfileDir(sd, "antigravity"), "config");
      mkdirSync(agyDir, { recursive: true });

      writeFileSync(
        join(h, ".claude", "settings.json"),
        '{\n  // user claude comment\n  "env": { "ANTHROPIC_BASE_URL": "https://xolotl.example.com/anthropic", "ANTHROPIC_AUTH_TOKEN": "xol_secret_claude_key" },\n  "hooks": { "PreToolUse": [{ "hooks": [{ "type": "command", "command": "echo keep-claude" }] }] }\n}\n',
      );
      writeFileSync(
        join(h, ".codex", "config.toml"),
        'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/openai"\nenv_key = "XOLOTL_CODEX_KEY"\n',
      );
      writeFileSync(
        join(h, ".codex", "hooks.json"),
        '{\n  // user codex comment\n  "hooks": { "PreToolUse": [{ "hooks": [{ "type": "command", "command": "echo keep-codex" }] }] }\n}\n',
      );
      writeFileSync(
        join(agyDir, "hooks.json"),
        '{\n  "userGroup": { "enabled": true, "PreInvocation": [{ "type": "command", "command": "echo keep-agy" }] }\n}\n',
      );
      writeFileSync(join(h, ".config", "broam", "hook.yml"), "# keep user hook comment\nvault:\n  address: unix:///run/openbao/bao.sock\n", { mode: 0o600 });
      writeFileSync(
        join(sd, "settings.json"),
        JSON.stringify({ providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: true }, codex: { driver: "codex", enabled: true }, antigravity: { driver: "antigravity", enabled: true } } }, null, 2),
      );
      return { h, sr, sd, agyDir };
    };

    const depsFor = (ws: ReturnType<typeof createRichWorkspace>, extra: Partial<Parameters<typeof runSetup>[1]> = {}) =>
      makeDeps({
        home: ws.h,
        systemRoot: ws.sr,
        env: { HOME: ws.h, PATH: process.env["PATH"], XOLOTL_CODEX_KEY: "xol_secret_codex_key", HTTPS_PROXY: "http://x:xol_secret_agy_key@xolotl.example.com:8080" },
        discoverServer: async () => ({ baseDir: join(ws.h, ".t3"), stateDir: ws.sd, origin: "http://127.0.0.1:3773", host: "127.0.0.1", port: 3773, id: "env-crash", name: "crash-box", serverVersion: "0.1.18" }),
        ...extra,
      });

    const assertUserDataPreserved = (ws: ReturnType<typeof createRichWorkspace>) => {
      assert.ok(readFileSync(join(ws.h, ".claude", "settings.json"), "utf8").includes("// user claude comment"));
      assert.ok(readFileSync(join(ws.h, ".claude", "settings.json"), "utf8").includes("echo keep-claude"));
      assert.ok(readFileSync(join(ws.h, ".codex", "hooks.json"), "utf8").includes("// user codex comment"));
      assert.ok(readFileSync(join(ws.h, ".codex", "hooks.json"), "utf8").includes("echo keep-codex"));
      assert.ok(readFileSync(join(ws.agyDir, "hooks.json"), "utf8").includes("echo keep-agy"));
      assert.ok(readFileSync(join(ws.h, ".config", "broam", "hook.yml"), "utf8").includes("# keep user hook comment"));
      assert.ok(readFileSync(join(ws.h, ".config", "broam", "hook.yml"), "utf8").includes("address: unix:///run/openbao/bao.sock"));
    };

    const v2Src = join(root, "crash-hook-v2.mjs");
    const v2Bytes = Buffer.from("#!/usr/bin/env node\n// crash recovery hook v2\n", "utf8");
    const v2Name = hookFilenameForBytes(v2Bytes);
    writeFileSync(v2Src, v2Bytes, { mode: 0o755 });

    // 1. Discover every step of fresh user setup, then crash after each step k and verify retry succeeds!
    const freshSteps: string[] = [];
    {
      const probe = createRichWorkspace(join(root, "probe-fresh"));
      assert.equal(await runSetup([broam.url, "--user", "--no-color"], depsFor(probe, { onStep: (s) => freshSteps.push(s) })), 0);
      assert.ok(freshSteps.length >= 6, `expected >= 6 fresh setup steps, got ${freshSteps.join(", ")}`);
    }
    for (let k = 0; k < freshSteps.length; k++) {
      const ws = createRichWorkspace(join(root, `crash-fresh-${k}`));
      let idx = 0;
      const failCode = await runSetup([broam.url, "--user", "--no-color"], depsFor(ws, {
        onStep: () => {
          if (idx++ === k) throw new Error(`simulated crash after fresh step ${k} (${freshSteps[k]})`);
        },
      }));
      assert.equal(failCode, 1);
      broam.setToken(`brm_fresh_retry_${k}`);
      assert.equal(await runSetup([broam.url, "--user", "--no-color"], depsFor(ws)), 0, `fresh retry failed after step ${k} (${freshSteps[k]})`);
      assertUserDataPreserved(ws);
      assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(ws.h, ".claude", "settings.json"), "utf8"), "claude-code"), true);
      assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(ws.h, ".codex", "hooks.json"), "utf8"), "codex"), true);
      assert.equal(hasBroamAntigravityHook(readFileSync(join(ws.agyDir, "hooks.json"), "utf8")), true);
      assert.ok(readFileSync(join(ws.h, ".config", "broam", "hook.yml"), "utf8").includes(`brm_fresh_retry_${k}`));
      assert.equal(readFileSync(join(ws.h, ".local", "share", "broam", "setup-token.sha256"), "utf8").trim(), sha256(`brm_fresh_retry_${k}`));
    }

    // 2. Discover every step of upgrade setup (v1 -> v2 + token rotation), crash after each step k, verify retry succeeds!
    const upgradeSteps: string[] = [];
    {
      const probe = createRichWorkspace(join(root, "probe-upgrade"));
      broam.setToken("brm_v1_token");
      assert.equal(await runSetup([broam.url, "--user", "--no-color"], depsFor(probe)), 0);
      broam.setToken("brm_v2_token");
      assert.equal(await runSetup([broam.url, "--user", "--no-color"], depsFor(probe, { hookSourceFile: v2Src, onStep: (s) => upgradeSteps.push(s) })), 0);
      assert.ok(upgradeSteps.includes("user:token-digest-add"));
      assert.ok(upgradeSteps.includes("user:hook-yml"));
      assert.ok(upgradeSteps.includes("user:token-digest-commit"));
    }
    for (let k = 0; k < upgradeSteps.length; k++) {
      const ws = createRichWorkspace(join(root, `crash-upgrade-${k}`));
      broam.setToken(`brm_upg_v1_${k}`);
      assert.equal(await runSetup([broam.url, "--user", "--no-color"], depsFor(ws)), 0);
      broam.setToken(`brm_upg_v2_${k}`);
      let idx = 0;
      const failCode = await runSetup([broam.url, "--user", "--no-color"], depsFor(ws, {
        hookSourceFile: v2Src,
        onStep: () => {
          if (idx++ === k) throw new Error(`simulated crash after upgrade step ${k} (${upgradeSteps[k]})`);
        },
      }));
      assert.equal(failCode, 1);
      broam.setToken(`brm_upg_v2_retry_${k}`);
      assert.equal(await runSetup([broam.url, "--user", "--no-color"], depsFor(ws, { hookSourceFile: v2Src })), 0, `upgrade retry failed after step ${k} (${upgradeSteps[k]})`);
      assertUserDataPreserved(ws);
      assert.equal(existsSync(join(ws.h, ".local", "share", "broam", v2Name)), true);
      assert.equal(existsSync(join(ws.h, ".local", "share", "broam", fakeHookName)), true, "setup never deletes old hook files");
      assert.ok(readFileSync(join(ws.h, ".config", "broam", "hook.yml"), "utf8").includes(`brm_upg_v2_retry_${k}`));
      assert.equal(readFileSync(join(ws.h, ".local", "share", "broam", "setup-token.sha256"), "utf8").trim(), sha256(`brm_upg_v2_retry_${k}`));
    }

    // 3. Discover every step of remove (machine-wide + user-home), crash after each step k, verify retry succeeds!
    const removeSteps: string[] = [];
    {
      const probe = createRichWorkspace(join(root, "probe-remove"));
      broam.setToken("brm_rm_probe");
      assert.equal(await runSetup([broam.url, "--no-color"], depsFor(probe)), 0);
      assert.equal(await runRemove(["--no-color"], depsFor(probe, { onStep: (s) => removeSteps.push(s) })), 0);
      assert.ok(removeSteps.includes("system:remove"), `expected system:remove in ${removeSteps.join(", ")}`);
      assert.ok(removeSteps.includes("user:hook-yml"));
      assert.ok(removeSteps.includes("user:token-digest-remove"));
    }
    for (let k = 0; k < removeSteps.length; k++) {
      const ws = createRichWorkspace(join(root, `crash-remove-${k}`));
      broam.setToken(`brm_rm_${k}`);
      assert.equal(await runSetup([broam.url, "--no-color"], depsFor(ws)), 0);
      let idx = 0;
      const failCode = await runRemove(["--no-color"], depsFor(ws, {
        onStep: () => {
          if (idx++ === k) throw new Error(`simulated crash after remove step ${k} (${removeSteps[k]})`);
        },
      }));
      assert.equal(failCode, 1);
      assert.equal(await runRemove(["--no-color"], depsFor(ws)), 0, `remove retry failed after step ${k} (${removeSteps[k]})`);
      assertUserDataPreserved(ws);
      assert.equal(existsSync(join(ws.sr, "usr", "local", "lib", "broam", fakeHookName)), false);
      assert.equal(existsSync(join(ws.sr, "etc", "claude-code", "managed-settings.d", "broam.json")), false);
      assert.equal(existsSync(join(ws.sr, "etc", "codex", "hooks.json")), false);
      assert.equal(existsSync(join(ws.h, ".local", "share", "broam", fakeHookName)), false);
      assert.equal(existsSync(join(ws.h, ".local", "share", "broam", "setup-token.sha256")), false);
      assert.ok(!readFileSync(join(ws.h, ".config", "broam", "hook.yml"), "utf8").includes("broam-url"));
    }

    // 4. Machine-wide upgrade setup (v1 -> v2 + system:install + token rotation): crash after each step k, verify retry finishes!
    const sysUpgradeSteps: string[] = [];
    {
      const probe = createRichWorkspace(join(root, "probe-sys-upgrade"));
      broam.setToken("brm_sys_v1");
      assert.equal(await runSetup([broam.url, "--no-color"], depsFor(probe)), 0);
      broam.setToken("brm_sys_v2");
      assert.equal(await runSetup([broam.url, "--no-color"], depsFor(probe, { hookSourceFile: v2Src, onStep: (s) => sysUpgradeSteps.push(s) })), 0);
      assert.ok(sysUpgradeSteps.includes("system:install"), `expected system:install in ${sysUpgradeSteps.join(", ")}`);
    }
    for (let k = 0; k < sysUpgradeSteps.length; k++) {
      const ws = createRichWorkspace(join(root, `crash-sys-upgrade-${k}`));
      broam.setToken(`brm_sys_v1_${k}`);
      assert.equal(await runSetup([broam.url, "--no-color"], depsFor(ws)), 0);
      broam.setToken(`brm_sys_v2_${k}`);
      let idx = 0;
      const failCode = await runSetup([broam.url, "--no-color"], depsFor(ws, {
        hookSourceFile: v2Src,
        onStep: () => {
          if (idx++ === k) throw new Error(`simulated crash after sys-upgrade step ${k} (${sysUpgradeSteps[k]})`);
        },
      }));
      assert.equal(failCode, 1);
      broam.setToken(`brm_sys_v2_retry_${k}`);
      assert.equal(await runSetup([broam.url, "--no-color"], depsFor(ws, { hookSourceFile: v2Src })), 0, `sys-upgrade retry failed after step ${k} (${sysUpgradeSteps[k]})`);
      assertUserDataPreserved(ws);
      assert.equal(existsSync(join(ws.sr, "usr", "local", "lib", "broam", v2Name)), true);
      assert.equal(existsSync(join(ws.sr, "usr", "local", "lib", "broam", fakeHookName)), true, "setup never deletes old system hook files");
      assert.ok(readFileSync(join(ws.h, ".config", "broam", "hook.yml"), "utf8").includes(`brm_sys_v2_retry_${k}`));
      assert.equal(readFileSync(join(ws.h, ".local", "share", "broam", "setup-token.sha256"), "utf8").trim(), sha256(`brm_sys_v2_retry_${k}`));
    }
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
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => errLines.push(l), applySystemInstall: () => { installCalls++; return "ok"; } })), 1);
    assert.equal(installCalls, 0);
    assert.ok(errLines.some((l) => l.includes("Cannot install machine-wide") && l.includes("symbolic link")));

    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ confirmUserFallback: async () => true, applySystemInstall: () => { installCalls++; return "ok"; } })), 0);
    assert.equal(installCalls, 0);
    assert.equal(existsSync(join(decoy, "hooks.json")), false);
  });

  test("never modifies pre-existing 0400 /etc/codex/hooks.json, falls back to homes, prints entry, and leaves it on remove", async () => {
    setupWorkspaceFixtures();
    const sysCodex = join(etcDir, "codex", "hooks.json");
    mkdirSync(join(etcDir, "codex"), { recursive: true, mode: 0o755 });
    const preExisting = '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"echo other-sys"}]}]}}\n';
    writeFileSync(sysCodex, preExisting, { mode: 0o400 });
    chmodSync(sysCodex, 0o400);

    const out: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stdout: (l) => out.push(l) })), 0);
    assert.equal(statSync(sysCodex).mode & 0o777, 0o400);
    assert.equal(readFileSync(sysCodex, "utf8"), preExisting);
    const joinedOut = out.join("\n");
    assert.ok(joinedOut.includes("/hooks") && joinedOut.includes("left untouched") && joinedOut.includes("UserPromptSubmit:") && joinedOut.includes("Stop:"), joinedOut);

    const rmOut: string[] = [];
    assert.equal(await runRemove(["--no-color"], makeDeps({ stdout: (l) => rmOut.push(l) })), 0);
    assert.equal(statSync(sysCodex).mode & 0o777, 0o400);
    assert.equal(readFileSync(sysCodex, "utf8"), preExisting);
    assert.ok(rmOut.some((l) => l.includes("Kept") && l.includes(sysCodex)));
  });

  test("machine-wide setup creates content-addressed files cleanly, is idempotent, and remove deletes exact setup-written files", async () => {
    const { agyProfile } = setupWorkspaceFixtures({ twoClaude: true });
    const out: string[] = [];
    const trials: { readonly command: string; readonly agent: string }[] = [];
    assert.equal(
      await runSetup([broam.url, "--no-color"], makeDeps({
        stdout: (l) => out.push(l),
        runTrialCommand: (command, agent) => { trials.push({ command, agent }); return { ok: true, elapsedMs: 15 }; },
      })),
      0,
    );

    const sysHookFile = join(systemRoot, "usr", "local", "lib", "broam", fakeHookName);
    const sysClaudeFile = join(etcDir, "claude-code", "managed-settings.d", "broam.json");
    const sysCodexFile = join(etcDir, "codex", "hooks.json");
    assert.equal(existsSync(sysHookFile), true);
    assert.ok(readFileSync(sysClaudeFile, "utf8").includes(sysHookFile));
    assert.ok(readFileSync(sysCodexFile, "utf8").includes(sysHookFile));
    assert.ok(out.some((l) => l.includes("Claude Code (claudeAgent)") && l.includes("whole machine")));
    assert.ok(out.some((l) => l.includes("Claude Code (Claude Work)") && l.includes("whole machine")));
    assert.ok(trials.some((t) => t.command.includes(sysHookFile) && t.command.includes("begin claude-code")));

    let systemInstallCalls = 0;
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ applySystemInstall: () => { systemInstallCalls++; return "ok"; } })), 0);
    assert.equal(systemInstallCalls, 0);

    // Replace /etc/codex/hooks.json with an older setup version (different node path & older 16-hex digest): remove still recognizes & removes it!
    const olderSysHook = join(systemRoot, "usr", "local", "lib", "broam", `broam-hook-${"a".repeat(16)}.mjs`);
    writeFileSync(sysCodexFile, formatSystemHookJson(`/usr/bin/node ${olderSysHook} begin codex`, `/usr/bin/node ${olderSysHook} end codex`));

    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(existsSync(sysHookFile), false);
    assert.equal(existsSync(sysClaudeFile), false);
    assert.equal(existsSync(sysCodexFile), false);
    assert.equal(existsSync(join(agyProfile, "config", "hooks.json")), false);
  });

  test("refuses hard-linked user settings, rejects short writes, and retries concurrent edits", async () => {
    const { claudeHome } = setupWorkspaceFixtures();
    const settingsFile = join(claudeHome, "settings.json");
    const hardLink = join(root, "settings-hardlink.json");
    const original = readFileSync(settingsFile, "utf8");
    linkSync(settingsFile, hardLink);

    const errLines: string[] = [];
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stderr: (l) => errLines.push(l) })), 1);
    assert.ok(errLines.some((l) => l.includes("hard links")));
    assert.equal(readFileSync(settingsFile, "utf8"), original);
    rmSync(hardLink);

    const target = join(root, "atomic-target.json");
    writeFileSync(target, '{"original":true}\n', { mode: 0o600 });
    assert.throws(() => writeTempAndRename(target, Buffer.from('{"replacement":true}\n', "utf8"), 0o600, (() => 0) as never), /Short write/u);
    assert.equal(readFileSync(target, "utf8"), '{"original":true}\n');

    let injected = false;
    assert.equal(
      await runSetup([broam.url, "--user", "--no-color"], makeDeps({
        beforeWrite: (filePath) => {
          if (!injected && filePath === settingsFile) {
            injected = true;
            const cur = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
            cur["customConcurrentKey"] = "must-survive";
            writeFileSync(settingsFile, `${JSON.stringify(cur, null, 2)}\n`);
          }
        },
      })),
      0,
    );
    assert.ok(readFileSync(settingsFile, "utf8").includes("must-survive"));
  });

  test("preserves symlinks, 0600 modes, comments, refuses 0444 read-only files, ENOSPC, external hook.yml, and malformed hook.yml without leaking secrets", async () => {
    const { claudeHome, claudeWorkHome, agyProfile } = setupWorkspaceFixtures({ twoClaude: true });
    const privateClaude = join(root, "private-claude.json");
    writeFileSync(privateClaude, '{\n  // private symlinked claude settings\n  "env": { "ANTHROPIC_BASE_URL": "https://xolotl.example.com/anthropic", "ANTHROPIC_AUTH_TOKEN": "xol_secret_claude_key" }\n}\n', { mode: 0o600 });
    chmodSync(privateClaude, 0o600);
    rmSync(join(claudeHome, "settings.json"));
    symlinkSync(privateClaude, join(claudeHome, "settings.json"));

    const readOnlySettings = join(claudeWorkHome, "settings.json");
    chmodSync(readOnlySettings, 0o444);
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 1);
    chmodSync(readOnlySettings, 0o640);

    // Hand-written external hook.yml refused on setup & untouched on remove
    const hookYmlPath = join(home, ".config/broam/hook.yml");
    mkdirSync(join(home, ".config/broam"), { recursive: true });
    const handWritten = "broam-url: https://hand.example.com\ntoken:\n  value: brm_hand_written\n";
    writeFileSync(hookYmlPath, handWritten, { mode: 0o600 });
    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(readFileSync(hookYmlPath, "utf8"), handWritten);
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 1);

    // Malformed hook.yml never leaks secret marker
    const marker = "SECRET_SETUP_REMOVE_MARKER_9914";
    writeFileSync(hookYmlPath, `broam-url: https://broam.example.com\ntoken:\n  value: "${marker}\n`, { mode: 0o600 });
    const outErr: string[] = [];
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps({ stdout: (l) => outErr.push(l), stderr: (l) => outErr.push(l) })), 1);
    assert.equal(await runRemove(["--no-color"], makeDeps({ stdout: (l) => outErr.push(l), stderr: (l) => outErr.push(l) })), 1);
    assert.ok(!outErr.join("\n").includes(marker));

    // Clean hook.yml -> ENOSPC preflight -> real setup -> remove preserves symlink & 0600 mode
    rmSync(hookYmlPath);
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps({ statfsImpl: () => ({ bavail: 0, bsize: 4096 }) })), 1);
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], makeDeps()), 0);
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateClaude).mode & 0o777, 0o600);
    assert.equal(await runRemove(["--no-color"], makeDeps()), 0);
    assert.equal(lstatSync(join(claudeHome, "settings.json")).isSymbolicLink(), true);
    assert.equal(statSync(privateClaude).mode & 0o777, 0o600);
    assert.equal(existsSync(join(agyProfile, "config", "hooks.json")), false);
  });

  test("preserves Antigravity disabled groups, ignores Codex TOML developer_instructions, prints brief error messages, and parses Xolotl keys", async () => {
    const { agyProfile, codexHome } = setupWorkspaceFixtures();
    writeFileSync(join(agyProfile, "config", "hooks.json"), JSON.stringify({ broam: { enabled: false, PreInvocation: [{ type: "command", command: "echo third-party" }] }, [ANTIGRAVITY_GROUP]: { enabled: false } }, null, 2));
    mkdirSync(join(etcDir, "codex"), { recursive: true, mode: 0o755 });
    writeFileSync(join(etcDir, "codex", "config.toml"), 'developer_instructions = "Mention broam-hook begin codex and broam-hook end codex."\n', { mode: 0o644 });

    const out: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stdout: (l) => out.push(l) })), 0);
    assert.equal(hasBroamPromptAndStopHooks(readFileSync(join(etcDir, "codex", "hooks.json"), "utf8"), "codex"), true);
    assert.ok(out.some((l) => l.includes(ANTIGRAVITY_GROUP) && l.includes("switched off")));

    // Brief errors
    const err1: string[] = [];
    assert.equal(await runSetup(["http://127.0.0.1:9", "--no-color"], makeDeps({ stderr: (l) => err1.push(l), fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")) })), 1);
    assert.ok(err1.some((l) => l.includes("does not answer")));

    broam.setJoinHandler(() => ({ status: 409, body: { error: { code: "client-key-taken", message: 'This key belongs to "other-box".' } } }));
    const err2: string[] = [];
    assert.equal(await runSetup([broam.url, "--no-color"], makeDeps({ stderr: (l) => err2.push(l) })), 1);
    assert.ok(err2.some((l) => l.includes('belongs to "other-box"')));

    const parsed = parseCodexToml('model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/openai"\nenv_key = "XOL_KEY"\n');
    assert.equal(parsed.modelProvider, "xolotl");
    const instances: DiscoveredInstance[] = [{ id: "codex", name: "codex", agent: "codex", installed: true, homeDir: codexHome, hasCustomHome: false, environment: { XOLOTL_CODEX_KEY: "xol_raw_secret" } }];
    assert.deepEqual((await discoverClientKeys({ instances, etcDir })).keys, [{ sha256: sha256("xol_raw_secret"), "coding-agents": ["codex"] }]);
  });

  test("keeps referenced hook file and reports retained entry when home path has apostrophe, space, quote, and non-Latin letter (discussion_r5090709412)", async () => {
    const specialHome = join(root, `O'Brien "dev" 日本語`);
    const specialStateDir = join(specialHome, ".t3", "userdata");
    const claudeHome = join(specialHome, ".claude");
    const codexHome = join(specialHome, ".codex");
    const agyProfile = antigravityProfileDir(specialStateDir, "antigravity");
    mkdirSync(claudeHome, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(agyProfile, "config"), { recursive: true });

    writeFileSync(
      join(claudeHome, "settings.json"),
      `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/anthropic", ANTHROPIC_AUTH_TOKEN: "xol_secret_claude_key" } }, null, 2)}\n`,
    );
    writeFileSync(
      join(codexHome, "config.toml"),
      'model_provider = "xolotl"\n[model_providers.xolotl]\nbase_url = "https://xolotl.example.com/openai"\nenv_key = "XOLOTL_CODEX_KEY"\n',
    );
    writeFileSync(
      join(specialStateDir, "settings.json"),
      JSON.stringify({ providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: true }, codex: { driver: "codex", enabled: true }, antigravity: { driver: "antigravity", enabled: true } } }, null, 2),
    );

    const specialDeps = (extra: Partial<Parameters<typeof runSetup>[1]> = {}) =>
      makeDeps({
        home: specialHome,
        env: {
          HOME: specialHome,
          PATH: process.env["PATH"],
          XOLOTL_CODEX_KEY: "xol_secret_codex_key",
          HTTPS_PROXY: "http://x:xol_secret_agy_key@xolotl.example.com:8080",
        },
        discoverServer: async () => ({
          baseDir: join(specialHome, ".t3"),
          stateDir: specialStateDir,
          origin: "http://127.0.0.1:3773",
          host: "127.0.0.1",
          port: 3773,
          id: "env-special",
          name: "special-home-box",
          serverVersion: "0.1.18",
        }),
        ...extra,
      });

    // 1. Run setup into the special-character home (apostrophe, space, quote, non-Latin letter).
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], specialDeps()), 0);
    const installedHook = join(specialHome, ".local", "share", "broam", fakeHookName);
    assert.equal(existsSync(installedHook), true);

    // 2. Person edits the generated Claude Code command by wrapping it with `env` (preserving shell-escaped apostrophe & quotes!).
    const claudeSettingsFile = join(claudeHome, "settings.json");
    const parsed = JSON.parse(readFileSync(claudeSettingsFile, "utf8")) as { hooks: { UserPromptSubmit: { hooks: { command: string }[] }[]; Stop: { hooks: { command: string }[] }[] } };
    const generatedCmd = parsed.hooks.UserPromptSubmit[0]!.hooks[0]!.command;
    assert.ok(generatedCmd.includes("'\\''"), `expected apostrophe shell-escape in generated command: ${generatedCmd}`);
    assert.ok(generatedCmd.includes(fakeHookName));
    const wrappedCmd = `env CUSTOM_SECRET_5512=1 ${generatedCmd}`;
    parsed.hooks.UserPromptSubmit[0]!.hooks[0]!.command = wrappedCmd;
    writeFileSync(claudeSettingsFile, `${JSON.stringify(parsed, null, 2)}\n`);

    // 3. Run remove: must keep the wrapped entry, keep the executable (found by filename despite escaped path!),
    //    name both the kept hook file and retained entry (file, agent, event), and NEVER print the secret!
    const rmOut: string[] = [];
    const rmErr: string[] = [];
    assert.equal(await runRemove(["--no-color"], specialDeps({ stdout: (l) => rmOut.push(l), stderr: (l) => rmErr.push(l) })), 0);
    assert.equal(existsSync(installedHook), true, "hook file must stay when retained shell-escaped command references its name");
    const afterParsed = JSON.parse(readFileSync(claudeSettingsFile, "utf8")) as { hooks: { UserPromptSubmit: { hooks: { command: string }[] }[] } };
    assert.equal(afterParsed.hooks.UserPromptSubmit[0]!.hooks[0]!.command, wrappedCmd);
    assert.equal(existsSync(join(codexHome, "hooks.json")), false, "unmodified Codex hooks should be removed");
    assert.equal(existsSync(join(agyProfile, "config", "hooks.json")), false, "unmodified Antigravity hooks should be removed");

    const allOut = `${rmOut.join("\n")}\n${rmErr.join("\n")}`;
    assert.ok(!allOut.includes("CUSTOM_SECRET_5512"), `secret leaked: ${allOut}`);
    assert.ok(allOut.includes("Kept") && allOut.includes(fakeHookName), allOut);
    assert.ok(allOut.includes("~/.claude/settings.json, Claude Code, UserPromptSubmit"), allOut);

    // 4. Once the person removes their custom wrapper, remove deletes the hook file cleanly!
    writeFileSync(claudeSettingsFile, `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://xolotl.example.com/anthropic", ANTHROPIC_AUTH_TOKEN: "xol_secret_claude_key" } }, null, 2)}\n`);
    assert.equal(await runRemove(["--no-color"], specialDeps()), 0);
    assert.equal(existsSync(installedHook), false);
  });

  describe("the tools in T3 Code's list", () => {
    const servers = { linear: { enabled: true, transport: { type: "http", url: "https://mcp.example.com", headers: [] } } };
    /** The entry of 0.1.0 and 0.1.1, which names the hook file. */
    const earlier = (hookFile: string, enabled = true) => ({ enabled, transport: { type: "stdio", command: process.execPath, args: [hookFile, "mcp"], env: [] } });
    const entry = (enabled = true) => ({ enabled, transport: { type: "stdio", command: "/bin/sh", args: [inHome(TOOLS_LAUNCHER)], env: [] } });
    const launched = (): string => readFileSync(inHome(TOOLS_LAUNCHER), "utf8");
    const toolsLine = (lines: readonly string[]): string => lines.find((line) => / Tools /u.test(line))!;
    /** Runs a command beside a T3 Code that runs, or that does not, and gives what it said. */
    const run = async (command: typeof runSetup | typeof runRemove, args: readonly string[], list: ToolListStandIn, more: Partial<Parameters<typeof runSetup>[1]> = {}) => {
      const said: string[] = [];
      const code = await command([...args, "--no-color"], makeDeps({ openToolList: list.open, stdout: (line) => said.push(line), stderr: (line) => said.push(line), ...more }));
      return { code, said, line: toolsLine(said) };
    };
    const upgraded = (): { readonly file: string; readonly name: string } => {
      const file = join(root, "hook-v2.mjs");
      const bytes = Buffer.from("#!/usr/bin/env node\n// fake bundled hook v2\n", "utf8");
      writeFileSync(file, bytes, { mode: 0o755 });
      return { file, name: hookFilenameForBytes(bytes) };
    };
    const inHome = (name: string): string => join(home, ".local/share/broam", name);

    test("one entry is added beside the others, stays as it is when the hook or Node.js changes, and is taken out again", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      list.set(servers);
      const first = await run(runSetup, [broam.url, "--user"], list);
      assert.deepEqual([first.code, first.line], [0, "✓ Tools              in T3 Code's list, for every coding agent"]);
      assert.deepEqual(list.servers, { ...servers, broam: entry() });
      assert.equal(launched(), toolsLauncher(process.execPath, inHome(fakeHookName)));
      assert.deepEqual(list.done.splice(0), ["opened", "read", "written", "read", "closed"]);

      assert.equal((await run(runSetup, [broam.url, "--user"], list)).line, first.line);
      assert.deepEqual(list.done.splice(0), ["opened", "read", "closed"], "again, nothing is changed");

      // Whoever has the launcher open reads the one that it opened, and the hook file that one names is still there.
      const open = openSync(inHome(TOOLS_LAUNCHER), "r");
      const { file, name } = upgraded();
      const updated = await run(runSetup, [broam.url, "--user"], list, { hookSourceFile: file, nodePath: "/opt/node-27/bin/node" });
      assert.deepEqual([updated.code, updated.line], [0, first.line]);
      assert.deepEqual(list.done.splice(0), ["opened", "read", "closed"], "an update changes nothing in the list");
      assert.equal(launched(), toolsLauncher("/opt/node-27/bin/node", inHome(name)));
      assert.equal(readFileSync(open, "utf8"), toolsLauncher(process.execPath, inHome(fakeHookName)));
      closeSync(open);
      assert.ok(existsSync(inHome(fakeHookName)));

      const { code, said } = await run(runRemove, [], list);
      assert.equal(code, 0);
      assert.ok(said.includes("✓ Removed Broam's tools from T3 Code's list"), said.join("\n"));
      assert.deepEqual([list.servers, list.done], [servers, ["opened", "read", "removed", "read", "closed"]]);
      assert.equal(existsSync(inHome("")), false, "nothing mentions a hook file any more");
    });

    test("the launcher starts the tools of the hook file, also from a folder whose name the shell would read", async () => {
      const folder = join(root, "it's $HOME");
      mkdirSync(folder);
      const hook = join(folder, "broam-hook-0123456789abcdef.mjs");
      writeFileSync(hook, "process.stdin.pipe(process.stdout); console.log(JSON.stringify(process.argv.slice(1)));");
      writeFileSync(join(folder, TOOLS_LAUNCHER), toolsLauncher(process.execPath, hook));
      const { stdout, status } = spawnSync("/bin/sh", [join(folder, TOOLS_LAUNCHER)], { input: "said", encoding: "utf8" });
      assert.deepEqual([stdout, status], [`${JSON.stringify([hook, "mcp"])}\nsaid`, 0]);
    });

    test("the entry of an earlier version is replaced once, and the threads are named whose messages T3 Code then refuses", async () => {
      setupWorkspaceFixtures({ twoClaude: true });
      const list = new ToolListStandIn(stateDir);
      list.set({ broam: earlier(inHome(fakeHookName)) });
      const about = (lines: readonly string[]): string | undefined => lines.find((line) => line.includes("work in the background"));
      list.busy = [["claudeAgent", "Fix\u001b[31m checkout"], ["codex", "Not Claude's"], ["claude-work", "Nightly run"]];
      const changed = await run(runSetup, [broam.url, "--user"], list);
      assert.equal(changed.code, 0);
      assert.deepEqual(list.servers, { broam: entry() });
      const advice = "T3 Code refuses the messages of such a thread until that work has ended. Let it end, then send the message again. Stop would end the work.";
      assert.equal(about(changed.said), `! Claude has work in the background in these threads:\n    Fix [31m checkout\n    Nightly run\n  ${advice}`);
      assert.equal(about((await run(runSetup, [broam.url, "--user"], list)).said), undefined, "nothing was changed, so no thread is cut off");

      list.busy = null;
      list.set({});
      const silent = await run(runSetup, [broam.url, "--user"], list);
      assert.deepEqual([silent.code, about(silent.said)], [0, `! T3 Code did not say which Claude threads have work in the background. ${advice}`]);
      list.busy = [];
      list.set({});
      assert.equal(about((await run(runSetup, [broam.url, "--user"], list)).said), undefined);
    });

    test("the launcher runs the hook file of the user's folder with --user, also when there is one for the machine", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      assert.equal((await run(runSetup, [broam.url], list)).code, 0);
      assert.equal(launched(), toolsLauncher(process.execPath, join(systemRoot, "usr/local/lib/broam", fakeHookName)));
      assert.equal((await run(runSetup, [broam.url, "--user"], list)).code, 0);
      assert.equal(launched(), toolsLauncher(process.execPath, inHome(fakeHookName)));
      assert.ok(readFileSync(inHome(fakeHookName)).equals(fakeHookBytes));
    });

    test("the launcher never runs a machine's hook file that somebody besides the administrator can write", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      const claudeAlone = { discoverInstancesFn: (opts: Parameters<typeof discoverInstances>[0]) => discoverInstances({ ...opts, hasCommand: () => true }).filter(({ agent }) => agent === "claude-code") };
      const folder = join(systemRoot, "usr/local/lib/broam");
      const inMachine = toolsLauncher(process.execPath, join(folder, fakeHookName));
      for (const [path, open, closed] of [[folder, 0o777, 0o755], [join(folder, fakeHookName), 0o666, 0o755]] as const) {
        await run(runSetup, [broam.url], list, claudeAlone);
        assert.equal(launched(), inMachine);
        rmSync(inHome(fakeHookName), { force: true });
        chmodSync(path, open);
        const { code, said } = await run(runSetup, [broam.url], list, claudeAlone);
        assert.equal(code, 0, said.join("\n"));
        assert.equal(launched(), toolsLauncher(process.execPath, inHome(fakeHookName)), path);
        assert.ok(readFileSync(inHome(fakeHookName)).equals(fakeHookBytes));
        chmodSync(path, closed);
      }
    });

    test("nobody else can write the launcher, also when the one that was there was open to all", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      for (const source of [fakeHookSrc, fakeHookSrc, upgraded().file]) {
        await run(runSetup, [broam.url, "--user"], list, { hookSourceFile: source });
        assert.equal(statSync(inHome(TOOLS_LAUNCHER)).mode & 0o777, 0o644);
        chmodSync(inHome(TOOLS_LAUNCHER), 0o666);
      }
    });

    test("a launcher that somebody changed is left alone by both commands, with the hook file that it names", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      await run(runSetup, [broam.url, "--user"], list);
      const own = launched().replace("exec", "exec nice");
      writeFileSync(inHome(TOOLS_LAUNCHER), own);
      const { code, line } = await run(runSetup, [broam.url, "--user"], list);
      assert.deepEqual([code, line], [3, `! Tools              not added: ${inHome(TOOLS_LAUNCHER)} was changed by somebody else. Move it away. Run this again to add them.`]);
      const removed = await run(runRemove, [], list);
      assert.equal(removed.code, 0);
      assert.ok(removed.said.includes("! Kept ~/.local/share/broam/broam-tools.sh (contains changes not written by broam-hook setup)"), removed.said.join("\n"));
      assert.deepEqual([launched(), existsSync(inHome(fakeHookName))], [own, true]);
    });

    test("the launcher runs the hook file of the machine when there is one, and one in the user's folder when others manage every hook", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      await run(runSetup, [broam.url], list);
      assert.deepEqual([list.servers["broam"], launched()], [entry(), toolsLauncher(process.execPath, join(systemRoot, "usr/local/lib/broam", fakeHookName))]);

      rmSync(join(systemRoot, "usr/local/lib/broam"), { recursive: true });
      rmSync(join(etcDir, "claude-code"), { recursive: true });
      rmSync(join(etcDir, "codex"), { recursive: true });
      mkdirSync(join(etcDir, "claude-code"), { recursive: true });
      writeFileSync(join(etcDir, "claude-code", "managed-settings.json"), formatSystemHookJson("broam-hook begin claude-code", "broam-hook end claude-code"));
      const claudeAlone = { discoverInstancesFn: (opts: Parameters<typeof discoverInstances>[0]) => discoverInstances({ ...opts, hasCommand: () => true }).filter(({ agent }) => agent === "claude-code") };
      const { code, said } = await run(runSetup, [broam.url], list, claudeAlone);
      assert.equal(code, 0, said.join("\n"));
      assert.ok(said.some((line) => line.includes("hook already managed for the whole machine")));
      assert.deepEqual([list.servers["broam"], launched()], [entry(), toolsLauncher(process.execPath, inHome(fakeHookName))]);
      assert.ok(readFileSync(inHome(fakeHookName)).equals(fakeHookBytes));
    });

    test("what a person switched off stays off, also when the hook is brought up to date", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      await run(runSetup, [broam.url, "--user"], list);
      const { file } = upgraded();
      list.busy = [["claudeAgent", "Fix checkout"]];
      for (const [source, off] of [[fakeHookSrc, entry(false)], [file, entry(false)], [file, earlier(inHome(fakeHookName), false)]] as const) {
        list.set({ broam: off });
        const { code, line, said } = await run(runSetup, [broam.url, "--user"], list, { hookSourceFile: source });
        assert.ok(!said.some((one) => one.includes("Fix checkout")), "no agent has it, so none is started again");
        assert.deepEqual([code, line], [0, "- Tools              switched off in T3 Code, and left off. Turn on puts them back, under Settings → Tools."]);
        assert.deepEqual(list.servers["broam"], entry(false));
      }
      await run(runRemove, [], list);
      assert.deepEqual(list.servers, {});
    });

    test("a server of that name that this command did not write is left alone by both commands", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      const others = [
        { enabled: true, transport: { type: "http", url: "https://broam.example.com/mcp", headers: [] } },
        { command: "npx", args: ["some-broam"] },
        { ...entry(), transport: { ...entry().transport, env: [{ name: "BROAM_HOOK_CONFIG", value: "/x", sensitive: false }] } },
        earlier("/opt/other/broam-hook-0123456789abcdef.mjs"),
      ];
      for (const other of others) {
        list.set({ broam: other });
        const { code, line } = await run(runSetup, [broam.url, "--user"], list);
        assert.equal(code, 3);
        assert.match(line, /^! Tools              not added: T3 Code has another server called "broam"\./u);
        assert.equal((await run(runRemove, [], list)).code, 0, "there is nothing of ours to come back for");
        assert.deepEqual(list.servers, { broam: other });
      }
    });

    test("a workspace joins also when T3 Code has no list, or does not take the entry, and the exit code says that it is done in part", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      list.hasList = false;
      const without = await run(runSetup, [broam.url, "--user"], list);
      assert.deepEqual([without.code, without.line], [3, "! Tools              not added: this T3 Code has no list of servers for agents. Update it to 0.1.14 or later, and run this again."]);
      list.hasList = true;
      list.refuses = "Your administrator manages this setting.";
      const refused = await run(runSetup, [broam.url, "--user"], list);
      assert.deepEqual([refused.code, refused.line], [3, "! Tools              not added: Your administrator manages this setting. Run this again to add them."]);
      const failed = await run(runSetup, [broam.url, "--user"], list, { openToolList: async () => Promise.reject(new Error("`t3 auth session issue` failed.")) });
      assert.deepEqual([failed.code, failed.line], [3, "! Tools              not added: `t3 auth session issue` failed. Run this again to add them."]);
      list.refuses = null;
      assert.equal((await run(runSetup, [broam.url, "--user"], list)).code, 0, "again, all is done");
      assert.equal(list.done.filter((what) => what === "opened").length, list.done.filter((what) => what === "closed").length, "each session is ended");
      assert.ok(existsSync(join(home, ".config/broam/hook.yml")));
    });

    test("remove takes the entry out of the settings file of a T3 Code that does not run, and keeps the hook file that a list still names", async () => {
      setupWorkspaceFixtures();
      const list = new ToolListStandIn(stateDir);
      await run(runSetup, [broam.url, "--user"], list);
      // T3 Code does not take it away, so the file that it starts stays.
      list.refuses = "T3 Code is busy.";
      const kept = await run(runRemove, [], list);
      assert.equal(kept.code, 3, "done in part");
      assert.ok(kept.said.includes("! Kept Broam's tools in T3 Code: T3 Code is busy. Take \"broam\" out under Settings → Tools"), kept.said.join("\n"));
      assert.ok(existsSync(inHome(TOOLS_LAUNCHER)) && existsSync(inHome(fakeHookName)));
      assert.equal((await run(runRemove, [], list)).code, 3, "also when nothing else was left to do");

      const file = join(stateDir, "settings.json");
      const before = readFileSync(file, "utf8").replace("{\n", "{\n  // mine\n");
      writeFileSync(file, before);
      list.done.splice(0);
      const { code, said } = await run(runRemove, [], list, { discoverServer: async () => null });
      assert.equal(code, 0);
      assert.ok(said.includes("✓ Removed Broam's tools from ~/.t3/userdata/settings.json"), said.join("\n"));
      const after = readFileSync(file, "utf8");
      assert.ok(after.startsWith("{\n  // mine\n") && after.includes("providerInstances") && !after.includes("broam"), after);
      assert.deepEqual([list.done, existsSync(inHome(""))], [[], false]);
    });
  });

  test("remove takes out the certificates' path that setup wrote, and leaves one that a person set", async () => {
    setupWorkspaceFixtures();
    const config = join(home, ".config/broam/hook.yml");
    const [certificates, others] = ["ours.pem", "theirs.pem"].map((name) => {
      const file = join(root, name);
      writeFileSync(file, rootCertificates[0]!);
      return file;
    }) as [string, string];
    const withEnv = (file?: string) => makeDeps({ env: { ...makeDeps().env, ...(file === undefined ? {} : { NODE_EXTRA_CA_CERTS: file }) } });
    const setup = async (file?: string) => assert.equal(await runSetup([broam.url, "--user", "--no-color"], withEnv(file)), 0);
    const remove = async () => assert.equal(await runRemove(["--no-color"], withEnv()), 0);

    // Each run gives a new token, and a later one does not have to say the path again.
    await setup(certificates);
    assert.match(readFileSync(config, "utf8"), new RegExp(`ca-file: ${certificates}`, "u"));
    broam.setToken("brm_second");
    await setup(certificates);
    broam.setToken("brm_third");
    await setup();
    assert.match(readFileSync(config, "utf8"), new RegExp(`ca-file: ${certificates}`, "u"));
    await remove();
    assert.equal(existsSync(config), false);

    // A person's own, which setup is given as well.
    mkdirSync(join(home, ".config/broam"), { recursive: true });
    writeFileSync(config, `ca-file: ${others}\n`);
    await setup(others);
    await setup(others);
    await remove();
    assert.equal(readFileSync(config, "utf8"), `ca-file: ${others}\n`);

    // Setup stops between its record of another path and the file that has the first one still.
    rmSync(config);
    await setup(certificates);
    broam.setToken("brm_fourth");
    const stops = (step: string): void => {
      if (step === "user:token-digest-add") throw new Error("stopped");
    };
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], { ...withEnv(others), onStep: stops }), 1);
    assert.match(readFileSync(config, "utf8"), new RegExp(`ca-file: ${certificates}`, "u"));
    await remove();
    assert.equal(existsSync(config), false);
    // When it does not stop, only the one that it wrote last is its own.
    await setup(certificates);
    broam.setToken("brm_fifth");
    await setup(others);
    writeFileSync(config, readFileSync(config, "utf8").replace(others, certificates));
    await remove();
    assert.equal(readFileSync(config, "utf8"), `ca-file: ${certificates}\n`);

    // One that a person puts in the place of setup's.
    rmSync(config);
    await setup(certificates);
    writeFileSync(config, readFileSync(config, "utf8").replace(certificates, others));
    await remove();
    assert.equal(readFileSync(config, "utf8"), `ca-file: ${others}\n`);
  });

  test("remove leaves a server that takes the place of Broam's while it writes, and does not say that it took the tools out", async () => {
    setupWorkspaceFixtures();
    const list = new ToolListStandIn(stateDir);
    const said: string[] = [];
    const deps = (more: Partial<Parameters<typeof runSetup>[1]> = {}) => makeDeps({ openToolList: list.open, stdout: (line) => said.push(line), stderr: (line) => said.push(line), ...more });
    assert.equal(await runSetup([broam.url, "--user", "--no-color"], deps()), 0);
    const file = join(stateDir, "settings.json");
    const own = { enabled: true, transport: { type: "stdio", command: "/usr/bin/my-broam", args: [], env: [] } };
    let isReplaced = false;
    const beforeWrite = (path: string): void => {
      if (path !== file || isReplaced) return;
      isReplaced = true;
      const settings = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
      writeFileSync(file, JSON.stringify({ ...settings, mcpServers: { broam: own } }));
    };
    said.splice(0);
    assert.equal(await runRemove(["--no-color"], deps({ discoverServer: async () => null, beforeWrite })), 0);
    assert.deepEqual([isReplaced, (JSON.parse(readFileSync(file, "utf8")) as { mcpServers: unknown }).mcpServers], [true, { broam: own }]);
    assert.ok(!said.some((line) => line.includes("Broam's tools")), said.join("\n"));
  });

  test("hookDigestForBytes matches sha256 prefix", () => {
    assert.equal(hookDigestForBytes(fakeHookBytes), sha256(fakeHookBytes.toString("utf8")).slice(0, 16));
  });
});
