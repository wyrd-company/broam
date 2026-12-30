#!/usr/bin/env node
// Verifies the self-contained Kiroshi plugin bundle in packages/kiroshi-plugin-broam/
// and optionally packs and verifies the npm tarball with zero runtime dependencies.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { buildSource } from "../packages/kiroshi-plugin-broam/scripts/build.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_DIR = join(REPO_ROOT, "packages", "kiroshi-plugin-broam");
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const GIT_SHA = /^[0-9a-f]{40}$/u;

const rootManifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
const { values } = parseArgs({
  options: {
    version: { type: "string" },
    "git-head": { type: "string" },
    pack: { type: "boolean", default: false },
    verify: { type: "boolean", default: false },
    out: { type: "string", default: join(REPO_ROOT, "dist") },
  },
  strict: true,
});

const version = values.version ?? rootManifest.version;
if (!SEMVER.test(version)) {
  console.error(`Invalid semver version: ${version}`);
  process.exit(1);
}
const gitHead = values["git-head"];
if (gitHead !== undefined && !GIT_SHA.test(gitHead)) {
  console.error(`Invalid 40-character hex git head: ${gitHead}`);
  process.exit(1);
}

const frontendFile = join(PKG_DIR, "src", "frontend.mjs");
const expectedFrontend = buildSource();
if (!existsSync(frontendFile) || readFileSync(frontendFile, "utf8") !== expectedFrontend) {
  console.error(`Out-of-date ${frontendFile}; run node packages/kiroshi-plugin-broam/scripts/build.mjs.`);
  process.exit(1);
}

function verifyUnpackedPackage(pkgRoot) {
  const manifest = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
  if (manifest.name !== "@wyrd-company/kiroshi-plugin-broam") {
    throw new Error(`Unexpected package name: ${manifest.name}`);
  }
  if (manifest.version !== version) {
    throw new Error(`Expected packed version ${version}, got ${manifest.version}`);
  }
  if (gitHead !== undefined && manifest.gitHead !== gitHead) {
    throw new Error(`Expected packed gitHead ${gitHead}, got ${manifest.gitHead}`);
  }
  if (!Array.isArray(manifest.keywords) || !manifest.keywords.includes("kiroshi-plugin")) {
    throw new Error("Packed package.json must include kiroshi-plugin in keywords.");
  }
  if (manifest.publishConfig?.access !== "public") {
    throw new Error("Packed package.json must set publishConfig.access to public.");
  }
  if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) {
    throw new Error("@wyrd-company/kiroshi-plugin-broam must have no runtime dependencies.");
  }
  if (manifest.kiroshi?.pluginId !== "wyrd.broam") {
    throw new Error(`Unexpected kiroshi.pluginId: ${manifest.kiroshi?.pluginId}`);
  }

  // Import both runtime modules from an isolated directory outside any node_modules tree.
  const probe = `
    import { pathToFileURL } from "node:url";
    const backend = await import(pathToFileURL(process.argv[1]).href);
    const frontend = await import(pathToFileURL(process.argv[2]).href);
    if (typeof backend.invoke !== "function" || typeof backend.resume !== "function" || !Array.isArray(backend.ACTIONS)) {
      throw new Error("Packed backend.mjs is missing invoke, resume, or ACTIONS.");
    }
    const step = backend.invoke({ operation: "wyrd.broam/v1/call", input: { action: "overview", payload: {} } });
    if (step[0] !== 1 || step[1]?.operation !== "connection.call") {
      throw new Error("Packed backend.mjs did not route overview through connection.call.");
    }
    const plugin = frontend.default;
    if (!plugin || typeof plugin.contractVersion !== "string" || !Array.isArray(plugin.contributions) || plugin.contributions.length === 0) {
      throw new Error("Packed frontend.mjs did not export a Kiroshi plugin definition.");
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", probe, join(pkgRoot, "src", "backend.mjs"), join(pkgRoot, "src", "frontend.mjs")], {
    cwd: pkgRoot,
    encoding: "utf8",
  });
}

if (values.pack) {
  const outDir = resolve(values.out);
  mkdirSync(outDir, { recursive: true });
  const stageDir = mkdtempSync(join(tmpdir(), "broam-plugin-pack-"));
  try {
    const pkgManifest = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
    pkgManifest.version = version;
    if (gitHead !== undefined) {
      pkgManifest.gitHead = gitHead;
    }
    if (pkgManifest.dependencies && Object.keys(pkgManifest.dependencies).length > 0) {
      throw new Error("@wyrd-company/kiroshi-plugin-broam must have no runtime dependencies.");
    }
    writeFileSync(join(stageDir, "package.json"), `${JSON.stringify(pkgManifest, null, 2)}\n`);
    cpSync(join(PKG_DIR, "LICENSE"), join(stageDir, "LICENSE"));
    cpSync(join(PKG_DIR, "README.md"), join(stageDir, "README.md"));
    // The image, the hook and the plugin are one release unit, so both packages carry its one changelog. Kiroshi shows it before an update.
    cpSync(join(REPO_ROOT, "CHANGELOG.md"), join(stageDir, "CHANGELOG.md"));
    mkdirSync(join(stageDir, "src"), { recursive: true });
    cpSync(join(PKG_DIR, "src", "backend.mjs"), join(stageDir, "src", "backend.mjs"));
    cpSync(join(PKG_DIR, "src", "frontend.mjs"), join(stageDir, "src", "frontend.mjs"));

    const packedName = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", outDir], {
      cwd: stageDir,
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/u)
      .at(-1);
    const expectedName = `wyrd-company-kiroshi-plugin-broam-${version}.tgz`;
    if (packedName !== expectedName) {
      throw new Error(`Expected tarball ${expectedName}, got ${packedName}`);
    }
    const tarball = join(outDir, packedName);
    if (!existsSync(tarball)) throw new Error(`Missing tarball ${tarball}`);

    if (values.verify) {
      const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
        .trim()
        .split(/\r?\n/u)
        .sort();
      const expected = ["package/CHANGELOG.md", "package/LICENSE", "package/README.md", "package/package.json", "package/src/backend.mjs", "package/src/frontend.mjs"];
      if (JSON.stringify(entries) !== JSON.stringify(expected)) {
        throw new Error(`Unexpected tarball entries:\nexpected: ${expected.join(", ")}\nactual:   ${entries.join(", ")}`);
      }
      const checkDir = mkdtempSync(join(tmpdir(), "broam-plugin-check-"));
      try {
        execFileSync("tar", ["-xzf", tarball, "-C", checkDir]);
        verifyUnpackedPackage(join(checkDir, "package"));
      } finally {
        rmSync(checkDir, { recursive: true, force: true });
      }
    }
    console.log(tarball);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
} else {
  if (values.verify) verifyUnpackedPackage(PKG_DIR);
  console.log(`Verified ${PKG_DIR}`);
}
