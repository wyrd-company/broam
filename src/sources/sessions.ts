import { createHash } from "node:crypto";

import type { CodingAgent, KnownProvider } from "../interface/v0-2/http-api.generated.ts";

/** What Xolotl calls the place where it found a conversation's ID. */
const SOURCES: Record<CodingAgent, string> = { "claude-code": "claude-code", codex: "codex", antigravity: "cloud-code" };
/** T3 Code's drivers for the coding agents whose use Broam measures. */
export const DRIVERS: Readonly<Record<string, { readonly agent: CodingAgent; readonly provider: KnownProvider }>> = {
  claudeAgent: { agent: "claude-code", provider: "claude" },
  codex: { agent: "codex", provider: "codex" },
  antigravity: { agent: "antigravity", provider: "antigravity" },
};

/** The provider that a coding agent uses. */
export const providerOf = (agent: CodingAgent): KnownProvider => Object.values(DRIVERS).find((one) => one.agent === agent)!.provider;

/** The number that Antigravity sends in place of a conversation's ID: its 64-bit FNV-1a hash, as a signed decimal. */
function antigravityNumber(conversation: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(conversation)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return BigInt.asIntN(64, hash).toString();
}

/** The name by which Xolotl knows a conversation, worked out from the ID that its coding agent gives it. */
export function sessionDigest(agent: CodingAgent, conversation: string): string {
  const hash = createHash("sha256");
  for (const part of [SOURCES[agent], agent === "antigravity" ? antigravityNumber(conversation) : conversation]) {
    const bytes = Buffer.from(part);
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  return hash.digest("hex").slice(0, 32);
}
