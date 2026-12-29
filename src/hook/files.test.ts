import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { parseCodexToml } from "./discover.ts";
import {
  formatHookConfig,
  hasBroamAntigravityHook,
  hasBroamCodexTomlHook,
  hasBroamPromptAndStopHooks,
  isBroamHookCommand,
  mergeAntigravityHooks,
  mergePromptAndStopHooks,
  removeAntigravityHooks,
  removePromptAndStopHooks,
  shellCommand,
} from "./files.ts";

const BEGIN_CLAUDE = shellCommand(["/usr/local/bin/node", "/home/ada/.local/share/broam/broam-hook.mjs", "begin", "claude-code"]);
const END_CLAUDE = shellCommand(["/usr/local/bin/node", "/home/ada/.local/share/broam/broam-hook.mjs", "end", "claude-code"]);
const BEGIN_CODEX = shellCommand(["/usr/local/bin/node", "/home/ada/.local/share/broam/broam-hook.mjs", "begin", "codex"]);
const END_CODEX = shellCommand(["/usr/local/bin/node", "/home/ada/.local/share/broam/broam-hook.mjs", "end", "codex"]);
const BEGIN_AGY = shellCommand(["/usr/local/bin/node", "/home/ada/.local/share/broam/broam-hook.mjs", "begin", "antigravity"]);
const END_AGY = shellCommand(["/usr/local/bin/node", "/home/ada/.local/share/broam/broam-hook.mjs", "end", "antigravity"]);

suite("hook file matching and merging rules", () => {
  test("recognizes Broam hook commands with or without node and quoted paths, and rejects unrelated commands", () => {
    assert.equal(isBroamHookCommand("broam-hook begin claude-code"), true);
    assert.equal(isBroamHookCommand("/usr/local/bin/broam-hook end codex"), true);
    assert.equal(isBroamHookCommand(BEGIN_CLAUDE, { moment: "begin", agent: "claude-code" }), true);
    assert.equal(isBroamHookCommand(BEGIN_CLAUDE, { moment: "end", agent: "claude-code" }), false);
    assert.equal(isBroamHookCommand(BEGIN_CLAUDE, { moment: "begin", agent: "codex" }), false);
    const spaced = shellCommand(["/usr/bin/node", "/home/ada lovelace/.local/share/broam/broam-hook.mjs", "begin", "antigravity"]);
    assert.equal(isBroamHookCommand(spaced, { moment: "begin", agent: "antigravity" }), true);

    assert.equal(isBroamHookCommand("my-broam-hook begin claude-code"), false);
    assert.equal(isBroamHookCommand("echo broam-hook begin claude-code"), false);
    assert.equal(isBroamHookCommand("broam-hook setup https://broam.example.com"), false);
    assert.equal(isBroamHookCommand("broam-hook begin gemini"), false);
  });

  test("Claude Code and Codex merge adds UserPromptSubmit and Stop, preserves other settings/hooks, is idempotent, and remove takes out only Broam", () => {
    // 1. Fresh file created from null.
    const fresh = mergePromptAndStopHooks(null, "claude-code", BEGIN_CLAUDE, END_CLAUDE, "broam.json");
    assert.equal(fresh.changed, true);
    assert.equal(hasBroamPromptAndStopHooks(fresh.content!, "claude-code"), true);

    // 2. Running merge a second time changes nothing (byte for byte).
    const second = mergePromptAndStopHooks(fresh.content!, "claude-code", BEGIN_CLAUDE, END_CLAUDE, "broam.json");
    assert.deepEqual(second, { changed: false, content: fresh.content });

    // 3. Removing from a Broam-only file signals deletion (content: null).
    const removedAll = removePromptAndStopHooks(fresh.content!, "claude-code", "broam.json");
    assert.deepEqual(removedAll, { changed: true, content: null });

    // 4. File with other settings and hooks keeps them untouched; a file without Broam stays byte-for-byte identical on remove.
    const otherOnly = '{\n  "model":"opus",\n  "hooks":{\n    "PreToolUse":[{"hooks":[{"type":"command","command":"check-tool"}]}],\n    "UserPromptSubmit":[{"matcher":"*","hooks":[{"type":"command","command":"other-prompt-hook"}]}]\n  }\n}\n';
    assert.deepEqual(removePromptAndStopHooks(otherOnly, "claude-code", "settings.json"), { changed: false, content: otherOnly });

    const merged = mergePromptAndStopHooks(otherOnly, "claude-code", BEGIN_CLAUDE, END_CLAUDE, "settings.json");
    assert.equal(merged.changed, true);
    const parsedMerged = JSON.parse(merged.content!) as { model: string; hooks: Record<string, unknown[]> };
    assert.equal(parsedMerged.model, "opus");
    assert.equal(parsedMerged.hooks["PreToolUse"]!.length, 1);
    assert.equal(parsedMerged.hooks["UserPromptSubmit"]!.length, 2);
    assert.equal(parsedMerged.hooks["Stop"]!.length, 1);

    // 5. Updating a stale Broam command replaces only Broam's entry without duplicating it.
    const upgraded = mergePromptAndStopHooks(merged.content!, "claude-code", "/opt/node /opt/broam-hook.mjs begin claude-code", "/opt/node /opt/broam-hook.mjs end claude-code", "settings.json");
    assert.equal(upgraded.changed, true);
    assert.equal((JSON.parse(upgraded.content!) as { hooks: { UserPromptSubmit: unknown[] } }).hooks.UserPromptSubmit.length, 2);

    // 6. Removing from a mixed file takes out only Broam and preserves sibling hooks and settings.
    const afterRemove = removePromptAndStopHooks(upgraded.content!, "claude-code", "settings.json");
    assert.equal(afterRemove.changed, true);
    assert.notEqual(afterRemove.content, null);
    assert.deepEqual(JSON.parse(afterRemove.content!), JSON.parse(otherOnly));

    // 7. Removing when Broam shared a matcher group with another hook preserves the sibling hook inside that group.
    const sharedGroup = JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "command", command: "keep-me" }, { type: "command", command: BEGIN_CODEX, timeout: 10 }] }],
        Stop: [{ hooks: [{ type: "command", command: END_CODEX, timeout: 10 }] }],
      },
    });
    const cleanedGroup = removePromptAndStopHooks(sharedGroup, "codex", "hooks.json");
    assert.equal(cleanedGroup.changed, true);
    assert.deepEqual(JSON.parse(cleanedGroup.content!), {
      hooks: {
        UserPromptSubmit: [{ matcher: "*", hooks: [{ type: "command", command: "keep-me" }] }],
      },
    });
  });

  test("Antigravity merge adds PreInvocation and PostInvocation, preserves other groups, is idempotent, and remove takes out only Broam", () => {
    const fresh = mergeAntigravityHooks(null, BEGIN_AGY, END_AGY, "hooks.json");
    assert.equal(fresh.changed, true);
    assert.equal(hasBroamAntigravityHook(fresh.content!), true);
    assert.deepEqual(mergeAntigravityHooks(fresh.content!, BEGIN_AGY, END_AGY, "hooks.json"), { changed: false, content: fresh.content });
    assert.deepEqual(removeAntigravityHooks(fresh.content!, "hooks.json"), { changed: true, content: null });

    const otherOnly = '{\n  "custom-audit":{"enabled":true,"PreInvocation":[{"type":"command","command":"audit-hook"}]}\n}\n';
    assert.deepEqual(removeAntigravityHooks(otherOnly, "hooks.json"), { changed: false, content: otherOnly });

    const merged = mergeAntigravityHooks(otherOnly, BEGIN_AGY, END_AGY, "hooks.json");
    assert.equal(merged.changed, true);
    assert.deepEqual(Object.keys(JSON.parse(merged.content!) as Record<string, unknown>).sort(), ["broam", "custom-audit"]);
    assert.deepEqual(mergeAntigravityHooks(merged.content!, BEGIN_AGY, END_AGY, "hooks.json"), { changed: false, content: merged.content });

    const cleaned = removeAntigravityHooks(merged.content!, "hooks.json");
    assert.equal(cleaned.changed, true);
    assert.deepEqual(JSON.parse(cleaned.content!), JSON.parse(otherOnly));
  });

  test("detects Codex hooks in config.toml outside comments and parses model_providers", () => {
    assert.equal(hasBroamCodexTomlHook("# broam-hook begin codex\nmodel_provider = \"xolotl\"\n"), false);
    assert.equal(hasBroamCodexTomlHook('command = "broam-hook begin codex"\n'), true);

    const parsed = parseCodexToml(`
model_provider = "xolotl" # comment

[model_providers.xolotl]
name = "xolotl"
base_url = "https://xolotl.example.com/codex/v1"
env_key = "XOLOTL_API_KEY"

[model_providers.xolotl.auth]
command = ["secrets-helper", "xolotl-key"]
`);
    assert.equal(parsed.modelProvider, "xolotl");
    assert.equal(parsed.providers["xolotl"]?.baseUrl, "https://xolotl.example.com/codex/v1");
    assert.equal(parsed.providers["xolotl"]?.envKey, "XOLOTL_API_KEY");
    assert.equal(parsed.providers["xolotl"]?.authCommand, "'secrets-helper' 'xolotl-key'");
  });

  test("formats hook.yml cleanly with optional ca-file", () => {
    assert.equal(
      formatHookConfig({ broamUrl: "https://broam.example.com", tokenFile: "~/.local/state/broam/workspace-token" }),
      "broam-url: https://broam.example.com\ntoken:\n  file: ~/.local/state/broam/workspace-token\n",
    );
    assert.equal(
      formatHookConfig({ broamUrl: "https://broam.example.com", tokenFile: "~/.local/state/broam/workspace-token", caFile: "/etc/ssl/ca.pem" }),
      "broam-url: https://broam.example.com\ntoken:\n  file: ~/.local/state/broam/workspace-token\nca-file: /etc/ssl/ca.pem\n",
    );
  });
});
