import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  ANTIGRAVITY_GROUP,
  hasBroamAntigravityHook,
  hasBroamCodexTomlHook,
  hasBroamPromptAndStopHooks,
  isBroamHookCommand,
  isOwnedHookCommand,
  mergeAntigravityHooks,
  mergeHookYaml,
  mergePromptAndStopHooks,
  removeAntigravityHooks,
  removeHookYaml,
  removePromptAndStopHooks,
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

describe("shell command helpers and path-based ownership", () => {
  test("quotes paths with spaces and splits them back cleanly", () => {
    const cmd = shellCommand(["/opt/My Node/node", "/home/jane doe/.local/share/broam/broam-hook.mjs", "begin", "claude-code"]);
    assert.deepEqual(splitShellWords(cmd), ["/opt/My Node/node", "/home/jane doe/.local/share/broam/broam-hook.mjs", "begin", "claude-code"]);
    assert.equal(isBroamHookCommand(cmd, { moment: "begin", agent: "claude-code" }), true);
    assert.equal(isBroamHookCommand(cmd, { moment: "end", agent: "claude-code" }), false);
  });

  test("recognizes ownership strictly by installed hook file path, including wrapped commands, while leaving other Broam hooks alone", () => {
    assert.equal(isOwnedHookCommand(BEGIN_CLAUDE, OWNED, "/home/user"), true);
    assert.equal(isOwnedHookCommand(`/usr/bin/env my-wrapper node ${OWNED_USER} begin claude-code`, OWNED, "/home/user"), true);
    assert.equal(isOwnedHookCommand(`sh -c "exec node '${OWNED_SYS}' begin codex"`, OWNED, "/home/user"), true);
    assert.equal(isOwnedHookCommand("node ~/.local/share/broam/broam-hook.mjs begin claude-code", OWNED, "/home/user"), true);

    // Independently provisioned Broam hooks from any other location are NOT ours.
    assert.equal(isOwnedHookCommand("/usr/local/bin/broam-hook begin claude-code", OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand("node /opt/company/broam-hook.mjs begin claude-code", OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand("broam-hook begin codex", OWNED, "/home/user"), false);
    assert.equal(isOwnedHookCommand("echo hello", OWNED, "/home/user"), false);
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

  test("removes a wrapped copy of our hook while leaving an independently provisioned Broam hook untouched", () => {
    const wrapped = `my-wrapper node ${OWNED_USER} begin claude-code`;
    const external = "/usr/local/bin/broam-hook begin claude-code";
    const text = JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: external, timeout: 10 }] },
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
    assert.ok(!removed.content.includes(wrapped), "wrapped owned hook must be removed");
    assert.ok(!removed.content.includes(END_CLAUDE), "owned Stop hook must be removed");
  });

  test("leaves files without owned entries byte-for-byte untouched on remove", () => {
    const raw = '{\n  "hooks": { "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "/opt/custom/broam-hook begin codex" }] }] }\n}\n';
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
    // User's "broam" group stays completely untouched and disabled!
    assert.equal(parsed["broam"]!["enabled"], false);
    assert.deepEqual(parsed["broam"]!["PreInvocation"], [{ type: "command", command: "echo third-party" }]);
    // Our dedicated "broam-hook" group is enabled and carries our hooks.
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

    // Even when updating commands inside a disabled broam-hook group, keep enabled: false!
    const oldBegin = shellCommand(["node", OWNED_USER, "begin", "antigravity"]);
    const newBegin = shellCommand(["/usr/bin/node", OWNED_USER, "begin", "antigravity"]);
    const updated = mergeAntigravityHooks(disabledByUser.replace(BEGIN_AGY, oldBegin), newBegin, END_AGY, OWNED, "hooks.json", "/home/user");
    assert.equal(updated.disabled, true);
    assert.equal((JSON.parse(updated.content!) as Record<string, Record<string, unknown>>)[ANTIGRAVITY_GROUP]!["enabled"], false);
  });
});

describe("Codex TOML managed hook detection", () => {
  test("ignores developer_instructions, comments, and single-event hooks; requires both real hook entries", () => {
    // Exact reproduction from review thread 8:
    assert.equal(
      hasBroamCodexTomlHook('developer_instructions = "Do not bypass broam-hook begin codex or broam-hook end codex."\n'),
      false,
    );
    assert.equal(
      hasBroamCodexTomlHook('developer_instructions = """\n[[hooks.UserPromptSubmit]]\ncommand = "broam-hook begin codex"\n"""\n'),
      false,
    );
    assert.equal(hasBroamCodexTomlHook("# broam-hook begin codex\n# broam-hook end codex\n"), false);
    // Only UserPromptSubmit without Stop:
    assert.equal(
      hasBroamCodexTomlHook('[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "broam-hook begin codex" }]\n'),
      false,
    );
    // Wrong agent (claude-code instead of codex):
    assert.equal(
      hasBroamCodexTomlHook(
        '[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "broam-hook begin claude-code" }]\n[[hooks.Stop]]\nhooks = [{ type = "command", command = "broam-hook end claude-code" }]\n',
      ),
      false,
    );
    // Both real Codex hooks (inline array form):
    assert.equal(
      hasBroamCodexTomlHook(
        '[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "node /usr/local/lib/broam/broam-hook.mjs begin codex" }]\n[[hooks.Stop]]\nhooks = [{ type = "command", command = "node /usr/local/lib/broam/broam-hook.mjs end codex" }]\n',
      ),
      true,
    );
    // Both real Codex hooks (nested array-of-tables form):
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

describe("hook.yml YAML preservation", () => {
  test("creates fresh hook.yml with broam-url and token.value, and removes it completely when nothing else exists", () => {
    const created = mergeHookYaml(null, { broamUrl: "https://broam.example.com", token: "brm_secret_1" }, "hook.yml");
    assert.equal(created.changed, true);
    assert.ok(created.content!.includes("broam-url: https://broam.example.com"));
    assert.ok(created.content!.includes("value: brm_secret_1"));

    const again = mergeHookYaml(created.content, { broamUrl: "https://broam.example.com", token: "brm_secret_1" }, "hook.yml");
    assert.equal(again.changed, false);
    assert.equal(again.content, created.content);

    const removed = removeHookYaml(created.content!, "hook.yml");
    assert.equal(removed.changed, true);
    assert.equal(removed.content, null);
  });

  test("preserves existing comments and other settings across setup and remove", () => {
    const manual = [
      "# Manually configured hook settings",
      "broam-url: https://old.example.com",
      "token:",
      "  file: ~/.local/state/broam/manual-token",
      "vault:",
      "  address: unix:///run/openbao/bao.sock",
      "",
    ].join("\n");

    // Removing before setup ever touched it leaves manual token.file untouched!
    const untouched = removeHookYaml(manual, "hook.yml");
    assert.equal(untouched.changed, false);
    assert.equal(untouched.content, manual);

    // Setup updates only broam-url and token.value, preserving comment and vault.
    const updated = mergeHookYaml(manual, { broamUrl: "https://new.example.com", token: "brm_new_2" }, "hook.yml");
    assert.equal(updated.changed, true);
    assert.ok(updated.content!.includes("# Manually configured hook settings"));
    assert.ok(updated.content!.includes("address: unix:///run/openbao/bao.sock"));
    assert.ok(updated.content!.includes("broam-url: https://new.example.com"));
    assert.ok(updated.content!.includes("value: brm_new_2"));

    // Remove takes out broam-url and token.value, keeping comment and vault (file is NOT deleted).
    const removed = removeHookYaml(updated.content!, "hook.yml");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes("# Manually configured hook settings"));
    assert.ok(removed.content.includes("address: unix:///run/openbao/bao.sock"));
    assert.ok(!removed.content.includes("broam-url"));
    assert.ok(!removed.content.includes("brm_new_2"));
  });

  test("keeps file when only comments remain after removing our settings", () => {
    const commented = "# Keep this note\nbroam-url: https://broam.example.com\ntoken:\n  value: brm_1\n";
    const removed = removeHookYaml(commented, "hook.yml");
    assert.equal(removed.changed, true);
    assert.ok(removed.content !== null);
    assert.ok(removed.content.includes("# Keep this note"));
    assert.ok(!removed.content.includes("broam-url"));
  });
});
