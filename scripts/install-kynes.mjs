#!/usr/bin/env node
// Downloads the pinned `kynes` release binary, verifies its SHA-256 checksum, and installs it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const VERSION = "0.3.0";
const REPO = "wyrd-company/kynes";

const ASSETS = {
  "linux-x64": {
    name: `kynes-${VERSION}-x86_64-unknown-linux-gnu.tar.gz`,
    sha256: "915450059ae0cfcd072aeddc92c43a2c551494204430fd5c53201d8deb0827ed",
  },
  "linux-arm64": {
    name: `kynes-${VERSION}-aarch64-unknown-linux-gnu.tar.gz`,
    sha256: "16bc70e2faf879b13a00f9dff1789b0eff8840af53259ba5901d5a26ffe6ec16",
  },
  "darwin-arm64": {
    name: `kynes-${VERSION}-aarch64-apple-darwin.tar.gz`,
    sha256: "eb7b59d2777de80d8f1bab4b4993f9ebaeb9070d7db282936285f8a496d00a4b",
  },
};

const archAliases = { amd64: "x64", x86_64: "x64", arm64: "arm64", aarch64: "arm64" };
const platform = process.env["KYNES_PLATFORM"] ?? process.platform;
const rawArch = process.env["KYNES_ARCH"] ?? process.env["TARGETARCH"] ?? process.arch;
const arch = archAliases[rawArch] ?? rawArch;
const dest = process.argv[2] ?? "/usr/local/bin/kynes";
const key = `${platform}-${arch}`;
const asset = ASSETS[key];
if (asset === undefined) {
  console.error(`Unsupported platform/arch for kynes ${VERSION}: ${key}`);
  process.exit(1);
}

const url = `https://github.com/${REPO}/releases/download/${VERSION}/${asset.name}`;
const temp = mkdtempSync(join(tmpdir(), "install-kynes-"));
try {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(buffer).digest("hex");
  if (actual !== asset.sha256) throw new Error(`SHA-256 mismatch for ${asset.name}: expected ${asset.sha256}, got ${actual}`);
  const archive = join(temp, asset.name);
  writeFileSync(archive, buffer);
  execFileSync("tar", ["-xzf", archive, "-C", temp]);
  const found = findBinary(temp, "kynes");
  if (found === null) throw new Error(`Binary 'kynes' not found inside ${asset.name}`);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(found, dest);
  chmodSync(dest, 0o755);
  console.log(`Installed kynes ${VERSION} (${key}) to ${dest}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}

function findBinary(dir, name) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      const nested = findBinary(full, name);
      if (nested !== null) return nested;
    } else if (entry === name && st.isFile()) {
      return full;
    }
  }
  return null;
}
