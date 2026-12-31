#!/usr/bin/env node
// Bundles the single-file Broam hook and its setup/remove CLI into packages/broam-hook/dist/
// with zero runtime dependencies, and optionally packs and verifies the npm tarball.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG_DIR = join(REPO_ROOT, "packages", "broam-hook");
const LICENSES_DIR = join(REPO_ROOT, "LICENSES");
/** Packages that `ws` tries to load for speed, and goes without. */
const WITHOUT = new Set(["bufferutil", "utf-8-validate"]);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

/** `bundledPackages` has each package's folder by its name, because pnpm puts what a dependency needs beside that dependency alone. */
function renderThirdPartyNotices(bundledPackages) {
  const sections = [
    "Third-party software bundled in @wyrd-company/broam-hook\n\nEach license text below is copied from LICENSES/ in the Broam repository.",
  ];
  for (const [name, folder] of Object.entries(bundledPackages)) {
    const manifestPath = join(REPO_ROOT, folder, "package.json");
    const licenseId = JSON.parse(readFileSync(manifestPath, "utf8")).license;
    const licenseFile = join(LICENSES_DIR, `${name}-${licenseId}.txt`);
    if (!existsSync(licenseFile)) {
      throw new Error(`Missing license file ${licenseFile} for bundled package "${name}" (${licenseId}).`);
    }
    const text = readFileSync(licenseFile, "utf8").replace(/\r\n/gu, "\n").trim();
    sections.push(`${"=".repeat(80)}\n${name} (${licenseId})\n${"=".repeat(80)}\n\n${text}`);
  }
  return `${sections.join("\n\n")}\n`;
}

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
  // What the bundle still loads, as esbuild knows it, also where it is loaded only when it is needed.
  for (const [name, { metafile }] of Object.entries({ "hook.mjs": hookResult, "cli.mjs": cliResult })) {
    const outside = Object.values(metafile.outputs).flatMap((output) => output.imports).map(({ path }) => path).filter((path) => !isBuiltin(path) && !WITHOUT.has(path));
    if (outside.length > 0) throw new Error(`dist/${name} must run as a single file, and loads ${outside.join(", ")}`);
  }
  const hookInputs = Object.keys(hookResult.metafile?.inputs ?? {});
  const forbiddenInHook = hookInputs.filter((input) => input.includes("jsonc-parser") || input.includes("smol-toml"));
  if (forbiddenInHook.length > 0) {
    throw new Error(`dist/hook.mjs must not bundle CLI-only parsers: ${forbiddenInHook.join(", ")}`);
  }
  const found = new Map();
  for (const input of [...hookInputs, ...Object.keys(cliResult.metafile?.inputs ?? {})]) {
    const match = /^.*node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/u.exec(input);
    if (match) found.set(match[1], match[0]);
  }
  const bundledPackages = Object.fromEntries([...found].sort(([one], [other]) => (one < other ? -1 : 1)));
  writeFileSync(join(outDir, "bundled-packages.json"), `${JSON.stringify(bundledPackages, null, 2)}\n`);
  writeFileSync(join(outDir, "THIRD_PARTY_NOTICES.txt"), renderThirdPartyNotices(bundledPackages));
  chmodSync(join(outDir, "hook.mjs"), 0o755);
  chmodSync(join(outDir, "cli.mjs"), 0o755);
  return { hookResult, cliResult, bundledPackages };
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

/** `cli.mjs` runs as one file: an installer keeps a copy of it beside the settings, to remove them when the package is gone. */
function verifyAlone(cli) {
  const folder = mkdtempSync(join(tmpdir(), "broam-hook-alone-"));
  try {
    const copy = join(folder, "remove-broam.mjs");
    cpSync(cli, copy);
    const run = (...given) => execFileSync(process.execPath, [copy, ...given], { cwd: folder, encoding: "utf8" });
    if (run("--version").trim() !== version || !run("remove", "--help").startsWith("Usage: broam-hook remove")) throw new Error("A copy of cli.mjs alone does not run.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function verifyBundle(distDir) {
  for (const name of ["hook.mjs", "cli.mjs"]) {
    const file = join(distDir, name);
    assertOnlyNodeBuiltins(file);
    const out = execFileSync(process.execPath, [file, "--version"], { encoding: "utf8" }).trim();
    if (out !== version) throw new Error(`Expected ${name} --version to print ${version}, got ${out}`);
  }
  verifyAlone(join(distDir, "cli.mjs"));
  const help = execFileSync(process.execPath, [join(distDir, "cli.mjs"), "--help"], { encoding: "utf8" });
  if (!help.includes("setup") || !help.includes("remove")) {
    throw new Error("cli.mjs --help did not list setup and remove.");
  }
}

const distDir = join(PKG_DIR, "dist");
const { bundledPackages } = await bundleInto(distDir);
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
    cpSync(join(REPO_ROOT, "CHANGELOG.md"), join(stageDir, "CHANGELOG.md"));
    cpSync(join(PKG_DIR, "README.md"), join(stageDir, "README.md"));
    cpSync(join(distDir, "THIRD_PARTY_NOTICES.txt"), join(stageDir, "THIRD_PARTY_NOTICES.txt"));
    mkdirSync(join(stageDir, "dist"), { recursive: true });
    cpSync(join(distDir, "cli.mjs"), join(stageDir, "dist", "cli.mjs"));
    cpSync(join(distDir, "hook.mjs"), join(stageDir, "dist", "hook.mjs"));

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
      const expected = ["package/CHANGELOG.md", "package/LICENSE", "package/README.md", "package/THIRD_PARTY_NOTICES.txt", "package/dist/cli.mjs", "package/dist/hook.mjs", "package/package.json"];
      if (JSON.stringify(entries) !== JSON.stringify(expected)) {
        throw new Error(`Unexpected tarball entries:\nexpected: ${expected.join(", ")}\nactual:   ${entries.join(", ")}`);
      }
      // Unpack in a clean temp dir with no node_modules anywhere above it and run the packed binary!
      const checkDir = mkdtempSync(join(tmpdir(), "broam-hook-check-"));
      try {
        execFileSync("tar", ["-xzf", tarball, "-C", checkDir]);
        verifyBundle(join(checkDir, "package", "dist"));
        const notices = readFileSync(join(checkDir, "package", "THIRD_PARTY_NOTICES.txt"), "utf8");
        for (const pkg of Object.keys(bundledPackages)) {
          if (!notices.includes(`${pkg} (`)) {
            throw new Error(`Packed THIRD_PARTY_NOTICES.txt is missing notice section for bundled package "${pkg}".`);
          }
        }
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
