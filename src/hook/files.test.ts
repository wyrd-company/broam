import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ANTIGRAVITY_GROUP,
  classifyHookYaml,
  findReferencingEvents,
  formatSystemHookJson,
  hasBroamAntigravityHook,
  hasBroamCodexTomlHook,
  hasBroamPromptAndStopHooks,
  hookDigestForBytes,
  hookFileMatchesName,
  hookFilenameForBytes,
  isBroamHookCommand,
  isOwnedHookCommand,
  isOwnedLauncher,
  isRecognizedSystemHookFile,
  mergeAntigravityHooks,
  mergeHookYaml,
  mergePromptAndStopHooks,
  parseContentAddressedHookName,
  redactUrl,
  removeAntigravityHooks,
  removeHookYaml,
  removePromptAndStopHooks,
  sha256Hex,
  shellCommand,
  splitShellWords,
  toolsLauncher,
} from "./files.ts";

const USER_DIR = "/home/user/.local/share/broam";
const SYS_DIR = "/usr/local/lib/broam";
const OWNED_DIRS = new Set([USER_DIR, SYS_DIR]);
const DIGEST_A = "0123456789abcdef";
const DIGEST_B = "fedcba9876543210";
const USER_HOOK_A = `${USER_DIR}/broam-hook-${DIGEST_A}.mjs`;
const USER_HOOK_B = `${USER_DIR}/broam-hook-${DIGEST_B}.mjs`;
const SYS_HOOK_A = `${SYS_DIR}/broam-hook-${DIGEST_A}.mjs`;
const BEGIN_CLAUDE = shellCommand(["node", USER_HOOK_A, "begin", "claude-code"]);
const END_CLAUDE = shellCommand(["node", USER_HOOK_A, "end", "claude-code"]);
const BEGIN_AGY = shellCommand(["node", USER_HOOK_A, "begin", "antigravity"]);
const END_AGY = shellCommand(["node", USER_HOOK_A, "end", "antigravity"]);

describe("content-addressed hook filenames (Round 3 Ruling 1)", () => {
  test("names hook files by first 16 hex chars of sha256 and detects edits", () => {
    const bytes = Buffer.from("#!/usr/bin/env node\nconsole.log('broam');\n", "utf8");
    const digest = hookDigestForBytes(bytes);
    assert.match(digest, /^[0-9a-f]{16}$/u);
    const filename = hookFilenameForBytes(bytes);
    assert.equal(filename, `broam-hook-${digest}.mjs`);
    assert.equal(parseContentAddressedHookName(filename), digest);
    assert.equal(parseContentAddressedHookName("broam-hook.mjs"), null);
    assert.equal(parseContentAddressedHookName("broam-hook-ZZZZZZZZZZZZZZZZ.mjs"), null);

    assert.equal(hookFileMatchesName(`${SYS_DIR}/${filename}`, bytes), true);
    assert.equal(hookFileMatchesName(`${SYS_DIR}/${filename}`, Buffer.from(`${bytes.toString("utf8")}// edited\n`, "utf8")), false);
    assert.equal(hookFileMatchesName(`${SYS_DIR}/broam-hook.mjs`, bytes), false);
  });
});

describe("the launcher of the tools", () => {
  test("is ours only when it is what setup writes, and nothing more", () => {
    const quoted = "/home/jane's doe/.local/share/broam";
    const ours: readonly (readonly [node: string, hookFile: string])[] = [["/usr/bin/node", USER_HOOK_A], ["node", SYS_HOOK_A], ["/opt/my node's/bin/node", `${quoted}/broam-hook-0123456789abcdef.mjs`]];
    const dirs = new Set([...OWNED_DIRS, quoted]);
    for (const [node, hookFile] of ours) assert.equal(isOwnedLauncher(toolsLauncher(node, hookFile), dirs), true, hookFile);

    const text = toolsLauncher("/usr/bin/node", USER_HOOK_A);
    const others = {
      "nothing": "",
      "no Node.js": toolsLauncher("/usr/bin/python3", USER_HOOK_A),
      "another folder": toolsLauncher("/usr/bin/node", "/opt/other/broam-hook-0123456789abcdef.mjs"),
      "a name without the hash": toolsLauncher("/usr/bin/node", USER_HOOK_A.replace(/-[0-9a-f]{16}/u, "")),
      "one more line": `${text}echo done\n`,
      "one line before": text.replace("\n", "\nexport A=b\n"),
      "one more command": text.replace(" mcp", " mcp && echo done"),
      "one more argument": text.replace(" mcp", " mcp --verbose"),
      "another argument": text.replace(" mcp", " begin"),
      "another shell": text.replace("/bin/sh", "/bin/bash"),
      "no exec": text.replace("exec ", ""),
      "quotes that setup does not write": text.replace("/usr/bin/node", "'/usr/bin/node'"),
      "no last line end": text.trimEnd(),
    };
    for (const [what, other] of Object.entries(others)) assert.equal(isOwnedLauncher(other, dirs), false, what);
    assert.equal(isOwnedLauncher(text, new Set()), false);
  });
});

describe("anchored character-for-character command ownership (Round 3 Ruling 2)", () => {
  test("quotes paths with spaces and splits them back cleanly", () => {
    const cmd = shellCommand(["/opt/My Node/node", `/home/jane doe/.local/share/broam/broam-hook-${DIGEST_A}.mjs`, "begin", "claude-code"]);
    assert.deepEqual(splitShellWords(cmd), ["/opt/My Node/node", `/home/jane doe/.local/share/broam/broam-hook-${DIGEST_A}.mjs`, "begin", "claude-code"]);
    assert.equal(isBroamHookCommand(cmd, { moment: "begin", agent: "claude-code" }), true);
    assert.equal(isBroamHookCommand(cmd, { moment: "end", agent: "claude-code" }), false);
    assert.equal(isOwnedHookCommand(cmd, new Set(["/home/jane doe/.local/share/broam"])), true);
  });

  test("matches ONLY exact setup-written commands with any node path and any 16-hex digest; rejects wrapped, printed, or altered commands", () => {
    assert.equal(isOwnedHookCommand(BEGIN_CLAUDE, OWNED_DIRS), true);
    assert.equal(isOwnedHookCommand(`/usr/bin/node ${USER_HOOK_B} end claude-code`, OWNED_DIRS), true);
    assert.equal(isOwnedHookCommand(`/usr/local/bin/node ${SYS_HOOK_A} begin codex`, OWNED_DIRS), true);
    assert.equal(isOwnedHookCommand(`node ${USER_HOOK_A} end antigravity`, OWNED_DIRS), true);

    // Exact Round 3 reviewer reproduction (r5090316008): printf printing hook path + begin + agent MUST NOT match!
    assert.equal(isOwnedHookCommand(`printf '%s %s %s' ${USER_HOOK_A} begin claude-code`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`echo ${USER_HOOK_A} begin claude-code`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`stat ${USER_HOOK_A}`, OWNED_DIRS), false);

    // Wrapped or user-modified commands belong to the person, NOT setup!
    assert.equal(isOwnedHookCommand(`my-wrapper node ${USER_HOOK_A} begin claude-code`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`/usr/bin/env node ${USER_HOOK_A} begin claude-code`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`sh -c "node ${SYS_HOOK_A} begin codex"`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`node ${USER_HOOK_A} begin claude-code --extra`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`node ${USER_HOOK_A} begin claude-code && echo ok`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`  node ${USER_HOOK_A} begin claude-code`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`node ${USER_DIR}/broam-hook.mjs begin claude-code`, OWNED_DIRS), false);

    // Independently provisioned Broam hooks from any other location are NOT ours.
    assert.equal(isOwnedHookCommand("/usr/local/bin/broam-hook begin claude-code", OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand(`node /opt/company/broam-hook-${DIGEST_A}.mjs begin claude-code`, OWNED_DIRS), false);
    assert.equal(isOwnedHookCommand("broam-hook begin codex", OWNED_DIRS), false);
  });
});

describe("machine-wide exact-byte recognition (Rules 1 & 3)", () => {
  test("recognizes exact setup-written system JSON (any node path, any 16-hex digest) and rejects any manual edit", () => {
    const exactCurrent = Buffer.from(formatSystemHookJson(`node ${SYS_HOOK_A} begin codex`, `node ${SYS_HOOK_A} end codex`), "utf8");
    assert.equal(isRecognizedSystemHookFile(exactCurrent, "codex", SYS_DIR), true);
    assert.equal(isRecognizedSystemHookFile(exactCurrent, "claude-code", SYS_DIR), false);

    const exactOlder = Buffer.from(formatSystemHookJson(`/usr/bin/node ${SYS_DIR}/broam-hook-${DIGEST_B}.mjs begin claude-code`, `/usr/bin/node ${SYS_DIR}/broam-hook-${DIGEST_B}.mjs end claude-code`), "utf8");
    assert.equal(isRecognizedSystemHookFile(exactOlder, "claude-code", SYS_DIR), true);

    const withExtra = Buffer.from(
      `${JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: "command", command: `node ${SYS_HOOK_A} begin codex`, timeout: 10 }] }],
            Stop: [{ hooks: [{ type: "command", command: `node ${SYS_HOOK_A} end codex`, timeout: 10 }] }],
            PreToolUse: [{ hooks: [{ type: "command", command: "echo admin" }] }],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    assert.equal(isRecognizedSystemHookFile(withExtra, "codex", SYS_DIR), false);
    assert.equal(isRecognizedSystemHookFile(Buffer.from(`${exactCurrent.toString("utf8")}\n`, "utf8"), "codex", SYS_DIR), false);
    assert.equal(isRecognizedSystemHookFile(Buffer.from(formatSystemHookJson("broam-hook begin codex", "broam-hook end codex"), "utf8"), "codex", SYS_DIR), false);
  });
});

describe("Claude Code and Codex JSON/JSONC hook editing", () => {
  test("merges into JSONC with comments, preserves every unrelated byte, is idempotent, and removes cleanly", () => {
    const existing = [
      "{",
      "  // keep my custom comment and key order",
      '  "model": "claude-opus-4-6",',
      '  "env": { "FOO": "bar", "Z": "1" },',
      '  "hooks": {',
      '    "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo pre" }] }],',
      '    "UserPromptSubmit": [',
      '      { "hooks": [{ "type": "command", "command": "echo existing-user" }] }',
      "    ]",
      "  }",
      "}",
      "",
    ].join("\n");

    const first = mergePromptAndStopHooks(existing, BEGIN_CLAUDE, END_CLAUDE, OWNED_DIRS, "settings.json");
    assert.equal(first.changed, true);
    assert.ok(first.content !== null);
    assert.ok(first.content.includes("// keep my custom comment and key order"));
    assert.ok(first.content.includes('"env": { "FOO": "bar", "Z": "1" }'));
    assert.ok(first.content.includes('"PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo pre" }] }]'));
    assert.equal(hasBroamPromptAndStopHooks(first.content, "claude-code"), true);

    const second = mergePromptAndStopHooks(first.content, BEGIN_CLAUDE, END_CLAUDE, OWNED_DIRS, "settings.json");
    assert.equal(second.changed, false);
    assert.equal(second.content, first.content);

    // Upgrading to a new digest replaces the old exact entry cleanly.
    const nextBegin = shellCommand(["node", USER_HOOK_B, "begin", "claude-code"]);
    const nextEnd = shellCommand(["node", USER_HOOK_B, "end", "claude-code"]);
    const upgraded = mergePromptAndStopHooks(first.content, nextBegin, nextEnd, OWNED_DIRS, "settings.json");
    assert.equal(upgraded.changed, true);
    assert.ok(upgraded.content!.includes(USER_HOOK_B));
    assert.ok(!upgraded.content!.includes(USER_HOOK_A));

    const removed = removePromptAndStopHooks(upgraded.content!, OWNED_DIRS, "settings.json");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes("// keep my custom comment and key order"));
    assert.ok(removed.content.includes("echo existing-user"));
    assert.equal(hasBroamPromptAndStopHooks(removed.content, "claude-code"), false);
  });

  test("leaves printf, stat, wrapped commands, and independent Broam hooks untouched on remove, and finds references to removed files", () => {
    const wrapped = `my-wrapper node ${USER_HOOK_A} begin claude-code`;
    const printfCmd = `printf '%s %s %s' ${USER_HOOK_A} begin claude-code`;
    const statCmd = `stat ${USER_HOOK_A}`;
    const external = "/usr/local/bin/broam-hook begin claude-code";
    const text = JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: external, timeout: 10 }] },
            { hooks: [{ type: "command", command: printfCmd, timeout: 10 }] },
            { hooks: [{ type: "command", command: statCmd, timeout: 10 }] },
            { hooks: [{ type: "command", command: wrapped, timeout: 10 }] },
            { hooks: [{ type: "command", command: BEGIN_CLAUDE, timeout: 10 }] },
          ],
          Stop: [{ hooks: [{ type: "command", command: END_CLAUDE, timeout: 10 }] }],
        },
      },
      null,
      2,
    );

    const removed = removePromptAndStopHooks(text, OWNED_DIRS, "settings.json");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes(external), "independent Broam hook must stay");
    assert.ok(removed.content.includes(printfCmd), "printf mentioning hook path + args must stay");
    assert.ok(removed.content.includes(statCmd), "stat mentioning hook path must stay");
    assert.ok(removed.content.includes(wrapped), "user-wrapped command is theirs and must stay");
    assert.ok(!removed.content.includes(`"${BEGIN_CLAUDE}"`), "exact owned begin command must be removed");
    assert.ok(!removed.content.includes(END_CLAUDE), "exact owned end command must be removed");

    const events = findReferencingEvents(removed.content, new Set([`broam-hook-${DIGEST_A}.mjs`]), "prompt-stop");
    assert.deepEqual(events, ["UserPromptSubmit"]);
    assert.equal(redactUrl("https://alice:secret@broam.example.com/base/?token=1"), "https://broam.example.com/base");
    assert.equal(redactUrl("not a url"), "[invalid address]");
  });

  test("returns content null when removing our hooks leaves an empty object with no comments", () => {
    const added = mergePromptAndStopHooks(null, BEGIN_CLAUDE, END_CLAUDE, OWNED_DIRS, "broam.json");
    const removed = removePromptAndStopHooks(added.content!, OWNED_DIRS, "broam.json");
    assert.equal(removed.changed, true);
    assert.equal(removed.content, null);
  });

  test("refuses malformed JSON and non-object JSON", () => {
    assert.throws(() => mergePromptAndStopHooks("{ broken", BEGIN_CLAUDE, END_CLAUDE, OWNED_DIRS, "settings.json"), /not valid JSON/u);
    assert.throws(() => mergePromptAndStopHooks("[]", BEGIN_CLAUDE, END_CLAUDE, OWNED_DIRS, "settings.json"), /must hold a JSON object/u);
  });
});

describe("Antigravity hooks.json dedicated group", () => {
  test("never touches a disabled user group named 'broam' and leaves our broam-hook group disabled when switched off", () => {
    const existing = JSON.stringify(
      {
        broam: { enabled: false, PreInvocation: [{ type: "command", command: "echo third-party" }] },
        [ANTIGRAVITY_GROUP]: { enabled: false, PreInvocation: [{ type: "command", command: BEGIN_AGY, timeout: 10 }], PostInvocation: [{ type: "command", command: END_AGY, timeout: 10 }] },
      },
      null,
      2,
    );
    const same = mergeAntigravityHooks(existing, BEGIN_AGY, END_AGY, OWNED_DIRS, "hooks.json");
    assert.equal(same.changed, false);
    assert.equal(same.disabled, true);

    const nextBegin = shellCommand(["/usr/bin/node", USER_HOOK_B, "begin", "antigravity"]);
    const updated = mergeAntigravityHooks(existing, nextBegin, END_AGY, OWNED_DIRS, "hooks.json");
    assert.equal(updated.disabled, true);
    const parsed = JSON.parse(updated.content!) as Record<string, Record<string, unknown>>;
    assert.equal(parsed["broam"]!["enabled"], false);
    assert.equal(parsed[ANTIGRAVITY_GROUP]!["enabled"], false);

    const removed = removeAntigravityHooks(updated.content!, OWNED_DIRS, "hooks.json");
    const afterRemove = JSON.parse(removed.content!) as Record<string, Record<string, unknown>>;
    assert.equal(afterRemove[ANTIGRAVITY_GROUP], undefined);
    assert.equal(afterRemove["broam"]!["enabled"], false);
  });
});

describe("Codex TOML managed hook detection", () => {
  test("ignores developer_instructions, comments, and single-event hooks; requires both real hook entries", () => {
    assert.equal(hasBroamCodexTomlHook('developer_instructions = "Do not bypass broam-hook begin codex or broam-hook end codex."\n'), false);
    assert.equal(hasBroamCodexTomlHook("# broam-hook begin codex\n# broam-hook end codex\n"), false);
    assert.equal(hasBroamCodexTomlHook('[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "broam-hook begin codex" }]\n'), false);
    assert.equal(
      hasBroamCodexTomlHook(`[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "node ${SYS_HOOK_A} begin codex" }]\n[[hooks.Stop]]\nhooks = [{ type = "command", command = "node ${SYS_HOOK_A} end codex" }]\n`),
      true,
    );
  });
});

describe("hook.yml multi-digest ownership and secret-safe parse errors", () => {
  test("recognizes either old or new token digest during transition and refuses external files", () => {
    const empty = new Set<string>();
    assert.equal(classifyHookYaml(null, empty, "hook.yml"), "absent");
    const created = mergeHookYaml(null, empty, { broamUrl: "https://broam.example.com", token: "brm_secret_1" }, "hook.yml");
    const d1 = sha256Hex("brm_secret_1");
    const d2 = sha256Hex("brm_secret_2");

    assert.equal(classifyHookYaml(created.content, new Set([d1]), "hook.yml"), "ours");
    assert.equal(classifyHookYaml(created.content, new Set([d1, d2]), "hook.yml"), "ours");
    assert.equal(classifyHookYaml(created.content, new Set([d2]), "hook.yml"), "external");
    assert.equal(classifyHookYaml(created.content, empty, "hook.yml"), "external");

    const removed = removeHookYaml(created.content!, new Set([d1, d2]), "hook.yml", () => false);
    assert.equal(removed.changed, true);
    assert.equal(removed.content, null);
  });

  test("preserves comments/ca-file and never leaks secret markers on parse error", () => {
    const caOnly = "# Corporate root CA\nca-file: /etc/ssl/corp.pem\n";
    assert.equal(classifyHookYaml(caOnly, new Set(), "hook.yml"), "unconfigured");
    const updated = mergeHookYaml(caOnly, new Set(), { broamUrl: "https://broam.example.com", token: "brm_owned_2" }, "hook.yml");
    const removed = removeHookYaml(updated.content!, new Set([sha256Hex("brm_owned_2")]), "hook.yml", () => false);
    assert.ok(removed.content!.includes("# Corporate root CA"));
    assert.ok(removed.content!.includes("ca-file: /etc/ssl/corp.pem"));
    assert.ok(!removed.content!.includes("brm_owned_2"));

    const marker = "SECRET_FILES_MARKER_4429";
    assert.throws(
      () => classifyHookYaml(`broam-url: https://broam.example.com\ntoken:\n  value: "${marker}\n`, new Set(), "/tmp/hook.yml"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /\/tmp\/hook\.yml.*line \d+/u);
        assert.ok(!error.message.includes(marker));
        return true;
      },
    );
  });
});
