import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ANTIGRAVITY_GROUP,
  classifyHookYaml,
  formatSystemHookJson,
  hasBroamAntigravityHook,
  hasBroamCodexTomlHook,
  hasBroamPromptAndStopHooks,
  isBroamHookCommand,
  isOwnedHookCommand,
  isRecognizedSystemHookFile,
  mergeAntigravityHooks,
  mergeHookYaml,
  mergePromptAndStopHooks,
  removeAntigravityHooks,
  removeHookYaml,
  removePromptAndStopHooks,
  sha256Hex,
  shellCommand,
  splitShellWords,
} from "./files.ts";

const OWNED_USER = "/home/user/.local/share/broam/broam-hook.mjs";
const OWNED_SYS = "/usr/local/lib/broam/broam-hook.mjs";
const OWNED = new Set([OWNED_USER, OWNED_SYS]);
const BEGIN_CLAUDE = shellCommand(["node", OWNED_USER, "begin", "claude-code"]);
const END_CLAUDE = shellCommand(["node", OWNED_USER, "end", "claude-code"]);
const BEGIN_AGY = shellCommand(["node", OWNED_USER, "begin", "antigravity"]);
const END_AGY = shellCommand(["node", OWNED_USER, "end", "antigravity"]);

describe("shell command helpers and invocation-based ownership (Rule 5)", () => {
  test("quotes paths with spaces and splits them back cleanly", () => {
    const cmd = shellCommand(["/opt/My Node/node", "/home/jane doe/.local/share/broam/broam-hook.mjs", "begin", "claude-code"]);
    assert.deepEqual(splitShellWords(cmd), ["/opt/My Node/node", "/home/jane doe/.local/share/broam/broam-hook.mjs", "begin", "claude-code"]);
    assert.equal(isBroamHookCommand(cmd, { moment: "begin", agent: "claude-code" }), true);
    assert.equal(isBroamHookCommand(cmd, { moment: "end", agent: "claude-code" }), false);
  });

  test("recognizes ownership ONLY when the command runs the installed hook file with begin|end and a coding agent", () => {
    assert.equal(isOwnedHookCommand(BEGIN_CLAUDE, OWNED, "/home/user"), true);
    assert.equal(isOwnedHookCommand(`/usr/bin/env my-wrapper node ${OWNED_USER} begin claude-code`, OWNED, "/home/user"), true);
    assert.equal(isOwnedHookCommand(`sh -c "exec node '${OWNED_SYS}' begin codex"`, OWNED, "/home/user"), true);
    assert.equal(isOwnedHookCommand("node ~/.local/share/broam/broam-hook.mjs begin claude-code", OWNED, "/home/user"), true);
    assert.equal(isOwnedHookCommand(`${OWNED_USER} end antigravity`, OWNED, "/home/user"), true);

    // Naming the path in any other command (such as stat or ls) is NOT running it!
    assert.equal(isOwnedHookCommand(`stat ${OWNED_USER}`, OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand(`ls -l ${OWNED_USER}`, OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand(`sha256sum ${OWNED_USER} /tmp/other`, OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand(`node ${OWNED_USER} --help`, OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand(`node ${OWNED_USER} begin unknown-agent`, OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand(`echo ${OWNED_USER} begin`, OWNED, "/home/user"), false);

    // Independently provisioned Broam hooks from any other location are NOT ours.
    assert.equal(isOwnedHookCommand("/usr/local/bin/broam-hook begin claude-code", OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand("node /opt/company/broam-hook.mjs begin claude-code", OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand("broam-hook begin codex", OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand("echo hello", OWNED, "/home/user"), false);
  });
});

describe("machine-wide exact-byte recognition (Rules 1 & 3)", () => {
  test("recognizes exact setup-written system JSON (including older node paths) and rejects any manual edit", () => {
    const exactCurrent = Buffer.from(formatSystemHookJson(`node ${OWNED_SYS} begin codex`, `node ${OWNED_SYS} end codex`), "utf8");
    assert.equal(isRecognizedSystemHookFile(exactCurrent, "codex", OWNED_SYS), true);
    assert.equal(isRecognizedSystemHookFile(exactCurrent, "claude-code", OWNED_SYS), false);

    const exactOlderNode = Buffer.from(formatSystemHookJson(`/usr/bin/node ${OWNED_SYS} begin claude-code`, `/usr/bin/node ${OWNED_SYS} end claude-code`), "utf8");
    assert.equal(isRecognizedSystemHookFile(exactOlderNode, "claude-code", OWNED_SYS), true);

    // Any extra hook, comment, whitespace change, or external hook path is NOT recognized.
    const withExtra = Buffer.from(
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [{ hooks: [{ type: "command", command: `node ${OWNED_SYS} begin codex`, timeout: 10 }] }],
            Stop: [{ hooks: [{ type: "command", command: `node ${OWNED_SYS} end codex`, timeout: 10 }] }],
            PreToolUse: [{ hooks: [{ type: "command", command: "echo admin" }] }],
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    assert.equal(isRecognizedSystemHookFile(withExtra, "codex", OWNED_SYS), false);

    const editedWhitespace = Buffer.from(`${exactCurrent.toString("utf8")}\n`, "utf8");
    assert.equal(isRecognizedSystemHookFile(editedWhitespace, "codex", OWNED_SYS), false);

    const externalPath = Buffer.from(formatSystemHookJson("broam-hook begin codex", "broam-hook end codex"), "utf8");
    assert.equal(isRecognizedSystemHookFile(externalPath, "codex", OWNED_SYS), false);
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

    const first = mergePromptAndStopHooks(existing, BEGIN_CLAUDE, END_CLAUDE, OWNED, "settings.json", "/home/user");
    assert.equal(first.changed, true);
    assert.ok(first.content !== null);
    assert.ok(first.content.includes("// keep my custom comment and key order"));
    assert.ok(first.content.includes('"env": { "FOO": "bar", "Z": "1" }'));
    assert.ok(first.content.includes('"PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "echo pre" }] }]'));
    assert.equal(hasBroamPromptAndStopHooks(first.content, "claude-code"), true);

    const second = mergePromptAndStopHooks(first.content, BEGIN_CLAUDE, END_CLAUDE, OWNED, "settings.json", "/home/user");
    assert.equal(second.changed, false);
    assert.equal(second.content, first.content);

    const removed = removePromptAndStopHooks(first.content, OWNED, "settings.json", "/home/user");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes("// keep my custom comment and key order"));
    assert.ok(removed.content.includes('"env": { "FOO": "bar", "Z": "1" }'));
    assert.ok(removed.content.includes("echo existing-user"));
    assert.equal(hasBroamPromptAndStopHooks(removed.content, "claude-code"), false);
  });

  test("removes a wrapped copy of our hook while leaving stat <hook> and independently provisioned Broam hooks untouched", () => {
    const wrapped = `my-wrapper node ${OWNED_USER} begin claude-code`;
    const external = "/usr/local/bin/broam-hook begin claude-code";
    const statCmd = `stat ${OWNED_USER}`;
    const text = JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: external, timeout: 10 }] },
            { hooks: [{ type: "command", command: statCmd, timeout: 10 }] },
            { hooks: [{ type: "command", command: wrapped, timeout: 10 }] },
          ],
          Stop: [{ hooks: [{ type: "command", command: END_CLAUDE, timeout: 10 }] }],
        },
      },
      null,
      2,
    );

    const removed = removePromptAndStopHooks(text, OWNED, "settings.json", "/home/user");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes(external), "independent Broam hook must stay");
    assert.ok(removed.content.includes(statCmd), "command merely naming hook path (stat) must stay");
    assert.ok(!removed.content.includes(wrapped), "wrapped owned hook must be removed");
    assert.ok(!removed.content.includes(END_CLAUDE), "owned Stop hook must be removed");
  });

  test("leaves files without owned entries byte-for-byte untouched on remove", () => {
    const raw = `{\n  "hooks": { "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "stat ${OWNED_USER}" }] }] }\n}\n`;
    const removed = removePromptAndStopHooks(raw, OWNED, "hooks.json", "/home/user");
    assert.equal(removed.changed, false);
    assert.equal(removed.content, raw);
  });

  test("returns content null when removing our hooks leaves an empty object with no comments", () => {
    const added = mergePromptAndStopHooks(null, BEGIN_CLAUDE, END_CLAUDE, OWNED, "broam.json");
    assert.equal(added.changed, true);
    const removed = removePromptAndStopHooks(added.content!, OWNED, "broam.json");
    assert.equal(removed.changed, true);
    assert.equal(removed.content, null);
  });

  test("refuses malformed JSON and non-object JSON", () => {
    assert.throws(() => mergePromptAndStopHooks("{ broken", BEGIN_CLAUDE, END_CLAUDE, OWNED, "settings.json"), /not valid JSON/u);
    assert.throws(() => mergePromptAndStopHooks("[]", BEGIN_CLAUDE, END_CLAUDE, OWNED, "settings.json"), /must hold a JSON object/u);
    assert.throws(() => mergePromptAndStopHooks("", BEGIN_CLAUDE, END_CLAUDE, OWNED, "settings.json"), /not valid JSON/u);
  });
});

describe("Antigravity hooks.json dedicated group", () => {
  test("never touches a disabled user group named 'broam' or enables third-party hooks", () => {
    const existing = [
      "{",
      '  "broam": {',
      '    "enabled": false,',
      '    "PreInvocation": [{ "type": "command", "command": "echo third-party" }]',
      "  }",
      "}",
      "",
    ].join("\n");

    const merged = mergeAntigravityHooks(existing, BEGIN_AGY, END_AGY, OWNED, "hooks.json", "/home/user");
    assert.equal(merged.changed, true);
    assert.equal(merged.disabled, false);
    assert.ok(merged.content !== null);
    const parsed = JSON.parse(merged.content) as Record<string, Record<string, unknown>>;
    assert.equal(parsed["broam"]!["enabled"], false);
    assert.deepEqual(parsed["broam"]!["PreInvocation"], [{ type: "command", command: "echo third-party" }]);
    assert.equal(parsed[ANTIGRAVITY_GROUP]!["enabled"], true);
    assert.equal(hasBroamAntigravityHook(merged.content), true);

    const removed = removeAntigravityHooks(merged.content, OWNED, "hooks.json", "/home/user");
    assert.equal(removed.changed, true);
    const afterRemove = JSON.parse(removed.content!) as Record<string, Record<string, unknown>>;
    assert.equal(afterRemove[ANTIGRAVITY_GROUP], undefined);
    assert.equal(afterRemove["broam"]!["enabled"], false);
    assert.deepEqual(afterRemove["broam"]!["PreInvocation"], [{ type: "command", command: "echo third-party" }]);
  });

  test("leaves our own broam-hook group disabled when a person switched it off and reports disabled", () => {
    const disabledByUser = JSON.stringify(
      {
        [ANTIGRAVITY_GROUP]: {
          enabled: false,
          PreInvocation: [{ type: "command", command: BEGIN_AGY, timeout: 10 }],
          PostInvocation: [{ type: "command", command: END_AGY, timeout: 10 }],
        },
      },
      null,
      2,
    );
    const res = mergeAntigravityHooks(disabledByUser, BEGIN_AGY, END_AGY, OWNED, "hooks.json", "/home/user");
    assert.equal(res.changed, false);
    assert.equal(res.disabled, true);
    assert.equal(res.content, disabledByUser);

    const newBegin = shellCommand(["/usr/bin/node", OWNED_USER, "begin", "antigravity"]);
    const updated = mergeAntigravityHooks(disabledByUser, newBegin, END_AGY, OWNED, "hooks.json", "/home/user");
    assert.equal(updated.disabled, true);
    assert.equal((JSON.parse(updated.content!) as Record<string, Record<string, unknown>>)[ANTIGRAVITY_GROUP]!["enabled"], false);
  });
});

describe("Codex TOML managed hook detection", () => {
  test("ignores developer_instructions, comments, and single-event hooks; requires both real hook entries", () => {
    assert.equal(hasBroamCodexTomlHook('developer_instructions = "Do not bypass broam-hook begin codex or broam-hook end codex."\n'), false);
    assert.equal(hasBroamCodexTomlHook('developer_instructions = """\n[[hooks.UserPromptSubmit]]\ncommand = "broam-hook begin codex"\n"""\n'), false);
    assert.equal(hasBroamCodexTomlHook("# broam-hook begin codex\n# broam-hook end codex\n"), false);
    assert.equal(hasBroamCodexTomlHook('[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "broam-hook begin codex" }]\n'), false);
    assert.equal(
      hasBroamCodexTomlHook('[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "broam-hook begin claude-code" }]\n[[hooks.Stop]]\nhooks = [{ type = "command", command = "broam-hook end claude-code" }]\n'),
      false,
    );
    assert.equal(
      hasBroamCodexTomlHook('[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "node /usr/local/lib/broam/broam-hook.mjs begin codex" }]\n[[hooks.Stop]]\nhooks = [{ type = "command", command = "node /usr/local/lib/broam/broam-hook.mjs end codex" }]\n'),
      true,
    );
    assert.equal(
      hasBroamCodexTomlHook(
        [
          "[[hooks.UserPromptSubmit]]",
          "[[hooks.UserPromptSubmit.hooks]]",
          'type = "command"',
          'command = "/usr/local/bin/broam-hook begin codex"',
          "[[hooks.Stop]]",
          "[[hooks.Stop.hooks]]",
          'type = "command"',
          'command = "/usr/local/bin/broam-hook end codex"',
        ].join("\n"),
      ),
      true,
    );
  });
});

describe("hook.yml token-digest ownership and secret-safe parse errors (Rules 6 & 7)", () => {
  test("creates fresh hook.yml, recognizes our token via digest, and deletes it when nothing else exists", () => {
    assert.equal(classifyHookYaml(null, null, "hook.yml"), "absent");
    const created = mergeHookYaml(null, null, { broamUrl: "https://broam.example.com", token: "brm_secret_1" }, "hook.yml");
    assert.equal(created.changed, true);
    assert.ok(created.content!.includes("broam-url: https://broam.example.com"));
    assert.ok(created.content!.includes("value: brm_secret_1"));

    const digest = sha256Hex("brm_secret_1");
    assert.equal(classifyHookYaml(created.content, digest, "hook.yml"), "ours");
    assert.equal(classifyHookYaml(created.content, null, "hook.yml"), "external");
    assert.equal(classifyHookYaml(created.content, sha256Hex("other"), "hook.yml"), "external");

    const again = mergeHookYaml(created.content, digest, { broamUrl: "https://broam.example.com", token: "brm_secret_1" }, "hook.yml");
    assert.equal(again.changed, false);
    assert.equal(again.content, created.content);

    const removed = removeHookYaml(created.content!, digest, "hook.yml");
    assert.equal(removed.changed, true);
    assert.equal(removed.content, null);
  });

  test("adds our fields to ca-file-only hook.yml and removes only ours while keeping comments and ca-file", () => {
    const caOnly = "# Corporate root CA\nca-file: /etc/ssl/corp.pem\n";
    assert.equal(classifyHookYaml(caOnly, null, "hook.yml"), "unconfigured");

    // Remove before setup ever wrote a token leaves it untouched.
    const untouched = removeHookYaml(caOnly, null, "hook.yml");
    assert.equal(untouched.changed, false);
    assert.equal(untouched.content, caOnly);

    const updated = mergeHookYaml(caOnly, null, { broamUrl: "https://broam.example.com", token: "brm_owned_2" }, "hook.yml");
    assert.equal(updated.changed, true);
    assert.ok(updated.content!.includes("# Corporate root CA"));
    assert.ok(updated.content!.includes("ca-file: /etc/ssl/corp.pem"));
    assert.ok(updated.content!.includes("broam-url: https://broam.example.com"));
    assert.ok(updated.content!.includes("value: brm_owned_2"));

    const removed = removeHookYaml(updated.content!, sha256Hex("brm_owned_2"), "hook.yml");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes("# Corporate root CA"));
    assert.ok(removed.content.includes("ca-file: /etc/ssl/corp.pem"));
    assert.ok(!removed.content.includes("broam-url"));
    assert.ok(!removed.content.includes("brm_owned_2"));
  });

  test("refuses hand-written hook.yml (token.value without digest, token.file, or broam-url only) on setup and leaves it untouched on remove", () => {
    const cases = [
      "broam-url: https://hand.example.com\ntoken:\n  value: brm_hand_written_token\n",
      "broam-url: https://old.example.com\ntoken:\n  file: ~/.local/state/broam/manual-token\n",
      "broam-url: https://only-url.example.com\n",
    ];
    for (const raw of cases) {
      assert.equal(classifyHookYaml(raw, null, "hook.yml"), "external");
      assert.throws(() => mergeHookYaml(raw, null, { broamUrl: "https://new.example.com", token: "brm_new" }, "hook.yml"), /was set up another way/u);
      const removed = removeHookYaml(raw, null, "hook.yml");
      assert.equal(removed.changed, false);
      assert.equal(removed.content, raw);
    }
  });

  test("never leaks secret markers from malformed hook.yml in parse errors (Rule 7)", () => {
    const marker = "SECRET_FILES_MARKER_4429";
    const malformedCases = [
      `broam-url: https://broam.example.com\ntoken:\n  value: "${marker}\n`,
      `broam-url: https://broam.example.com\ntoken:\n\tvalue: ${marker}\n`,
      `broam-url: https://broam.example.com\ntoken: { value: ${marker}\n`,
    ];
    for (const text of malformedCases) {
      assert.throws(
        () => classifyHookYaml(text, null, "/tmp/hook.yml"),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /\/tmp\/hook\.yml/u);
          assert.match(error.message, /line \d+/u);
          assert.ok(!error.message.includes(marker), `secret leaked in error: ${error.message}`);
          return true;
        },
      );
    }
  });

  test("keeps file when only comments remain after removing our settings", () => {
    const commented = "# Keep this note\nbroam-url: https://broam.example.com\ntoken:\n  value: brm_1\n";
    const removed = removeHookYaml(commented, sha256Hex("brm_1"), "hook.yml");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes("# Keep this note"));
    assert.ok(!removed.content.includes("broam-url"));
  });
});
