import assert from "node:assert/strict";
import { test } from "node:test";

import { sessionDigest } from "./sessions.ts";

test("a conversation's session is the one that Xolotl works out", () => {
  // Worked out with another program: SHA-256 over the source and the identifier, each after its length in eight bytes.
  const conversation = "5b0c8f0e-6a51-4d0e-9d3f-7f1f3c1e2a90";
  assert.equal(sessionDigest("claude-code", conversation), "f8f7178ba3ef885e4ee6958fe2fe27dc");
  assert.equal(sessionDigest("codex", conversation), "d28ad87723c9281e0ce04dd8ea8deaca");
  // Antigravity sends 7613348007062940794 in place of it.
  assert.equal(sessionDigest("antigravity", conversation), "aee214516b5e4783ddfa0a27e5b91cc6");
});
