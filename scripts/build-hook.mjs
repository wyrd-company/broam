#!/usr/bin/env node
// Bundles the single-file Broam hook and its setup/remove CLI into packages/broam-hook/dist/
// with zero runtime dependencies, and optionally packs and verifies the npm tarball.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_DIR = join(REPO_ROOT, "packages", "broam-hook");
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

const rootManifest = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
const { values } = parseArgs({
  options: {
    version: { type: "string" },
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

const versionPlugin = {
  name: "broam-inline-version",
  setup(pluginBuild) {
    pluginBuild.onLoad({ filter: /[/\\]src[/\\]version\.ts$/ }, () => ({
      contents: `export const VERSION = ${JSON.stringify(version)};\n`,
      loader: "js",
    }));
  },
};

async function bundleInto(outDir) {
  mkdirSync(outDir, { recursive: true });
  const shared = {
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    mainFields: ["module", "main"],
    conditions: ["import", "node", "default"],
    banner: { js: 'import { createRequire as __broamCreateRequire } from "node:module"; const require = __broamCreateRequire(import.meta.url);' },
    minify: true,
    metafile: true,
    plugins: [versionPlugin],
  };
  const hookResult = await build({
    ...shared,
    entryPoints: [join(REPO_ROOT, "src", "hook", "main.ts")],
    outfile: join(outDir, "hook.mjs"),
  });
  const cliResult = await build({
    ...shared,
    entryPoints: [join(REPO_ROOT, "src", "hook", "cli.ts")],
    outfile: join(outDir, "cli.mjs"),
  });
  const hookInputs = Object.keys(hookResult.metafile?.inputs ?? {});
  const forbiddenInHook = hookInputs.filter((input) => input.includes("jsonc-parser"));
  if (forbiddenInHook.length > 0) {
    throw new Error(`dist/hook.mjs must not bundle jsonc-parser: ${forbiddenInHook.join(", ")}`);
  }
  chmodSync(join(outDir, "hook.mjs"), 0o755);
  chmodSync(join(outDir, "cli.mjs"), 0o755);
  return { hookResult, cliResult };
}

function assertOnlyNodeBuiltins(filePath) {
  const source = readFileSync(filePath, "utf8");
  const imports = [...source.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu)]
    .map((m) => m[1] ?? m[2] ?? m[3])
    .filter(Boolean);
  const bad = imports.filter((spec) => !spec.startsWith("node:"));
  if (bad.length > 0) {
    throw new Error(`${filePath} has non-builtin imports: ${bad.join(", ")}`);
  }
}

function verifyBundle(distDir) {
  for (const name of ["hook.mjs", "cli.mjs"]) {
    const file = join(distDir, name);
    assertOnlyNodeBuiltins(file);
    const out = execFileSync(process.execPath, [file, "--version"], { encoding: "utf8" }).trim();
    if (out !== version) throw new Error(`Expected ${name} --version to print ${version}, got ${out}`);
  }
  const help = execFileSync(process.execPath, [join(distDir, "cli.mjs"), "--help"], { encoding: "utf8" });
  if (!help.includes("setup") || !help.includes("remove")) {
    throw new Error("cli.mjs --help did not list setup and remove.");
  }
}

const distDir = join(PKG_DIR, "dist");
await bundleInto(distDir);
if (values.verify) verifyBundle(distDir);

if (values.pack) {
  const outDir = resolve(values.out);
  mkdirSync(outDir, { recursive: true });
  const stageDir = mkdtempSync(join(tmpdir(), "broam-hook-pack-"));
  try {
    const pkgManifest = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
    pkgManifest.version = version;
    if (pkgManifest.dependencies && Object.keys(pkgManifest.dependencies).length > 0) {
      throw new Error("@wyrd-company/broam-hook must have no runtime dependencies.");
    }
    writeFileSync(join(stageDir, "package.json"), `${JSON.stringify(pkgManifest, null, 2)}\n`);
    cpSync(join(REPO_ROOT, "LICENSE"), join(stageDir, "LICENSE"));
    cpSync(join(PKG_DIR, "README.md"), join(stageDir, "README.md"));
    cpSync(distDir, join(stageDir, "dist"), { recursive: true });

    const packedName = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", outDir], {
      cwd: stageDir,
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/u)
      .at(-1);
    const expectedName = `wyrd-company-broam-hook-${version}.tgz`;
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
      const expected = ["package/LICENSE", "package/README.md", "package/dist/cli.mjs", "package/dist/hook.mjs", "package/package.json"];
      if (JSON.stringify(entries) !== JSON.stringify(expected)) {
        throw new Error(`Unexpected tarball entries:\nexpected: ${expected.join(", ")}\nactual:   ${entries.join(", ")}`);
      }
      // Unpack in a clean temp dir with no node_modules anywhere above it and run the packed binary!
      const checkDir = mkdtempSync(join(tmpdir(), "broam-hook-check-"));
      try {
        execFileSync("tar", ["-xzf", tarball, "-C", checkDir]);
        verifyBundle(join(checkDir, "package", "dist"));
      } finally {
        rmSync(checkDir, { recursive: true, force: true });
      }
    }
    console.log(tarball);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
} else {
  console.log(`Built ${distDir}`);
}
