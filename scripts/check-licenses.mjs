// Fails when an installed package across the pnpm workspace (root or packages/*) has a license
// that does not go with Broam's Apache-2.0, or when LICENSES/ or @wyrd-company/broam-hook's
// generated THIRD_PARTY_NOTICES.txt is out of sync with bundled packages.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED = new Set(["0BSD", "Apache-2.0", "BlueOak-1.0.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT", "Unlicense"]);
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function normalizeLicense(raw) {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object" && typeof raw.type === "string") return raw.type.trim();
  return "";
}

function isSpdxAllowed(expression) {
  const cleaned = expression.trim();
  if (!cleaned) return false;
  const tokens = [];
  const pattern = /\s*([()]|[A-Za-z0-9.+-]+)\s*/gyu;
  let index = 0;
  while (index < cleaned.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(cleaned);
    if (!match) return false;
    const raw = match[1];
    if (raw === "(" || raw === ")" || raw === "AND" || raw === "OR") tokens.push({ kind: raw });
    else if (raw === "WITH") return false;
    else tokens.push({ kind: "ID", value: raw });
    index = pattern.lastIndex;
  }
  let cursor = 0;
  const parseOr = () => {
    let left = parseAnd();
    if (!left) return null;
    while (tokens[cursor]?.kind === "OR") {
      cursor += 1;
      const right = parseAnd();
      if (!right) return null;
      left = { kind: "OR", left, right };
    }
    return left;
  };
  const parseAnd = () => {
    let left = parsePrimary();
    if (!left) return null;
    while (tokens[cursor]?.kind === "AND") {
      cursor += 1;
      const right = parsePrimary();
      if (!right) return null;
      left = { kind: "AND", left, right };
    }
    return left;
  };
  const parsePrimary = () => {
    const token = tokens[cursor];
    if (!token) return null;
    if (token.kind === "(") {
      cursor += 1;
      const inner = parseOr();
      if (!inner || tokens[cursor]?.kind !== ")") return null;
      cursor += 1;
      return inner;
    }
    if (token.kind === "ID") {
      cursor += 1;
      return token;
    }
    return null;
  };
  const ast = parseOr();
  if (!ast || cursor !== tokens.length) return false;
  const evalAst = (node) => {
    if (node.kind === "ID") return ALLOWED.has(node.value);
    if (node.kind === "AND") return evalAst(node.left) && evalAst(node.right);
    if (node.kind === "OR") return evalAst(node.left) || evalAst(node.right);
    return false;
  };
  return evalAst(ast);
}

function collectInstalledManifests(root) {
  const virtualStore = join(root, "node_modules", ".pnpm");
  if (!existsSync(virtualStore)) {
    throw new Error("No package is installed. Run `task install`.");
  }
  const manifests = [];
  for (const storeEntry of readdirSync(virtualStore)) {
    if (storeEntry === "node_modules" || storeEntry.startsWith(".")) continue;
    const nested = join(virtualStore, storeEntry, "node_modules");
    if (!existsSync(nested)) continue;
    for (const entry of readdirSync(nested)) {
      const fullPath = join(nested, entry);
      if (entry.startsWith("@")) {
        if (!lstatSync(fullPath).isDirectory()) continue;
        for (const scoped of readdirSync(fullPath)) {
          const pkgPath = join(fullPath, scoped);
          if (lstatSync(pkgPath).isSymbolicLink()) continue;
          const manifestPath = join(pkgPath, "package.json");
          if (existsSync(manifestPath)) manifests.push(manifestPath);
        }
      } else {
        if (lstatSync(fullPath).isSymbolicLink()) continue;
        const manifestPath = join(fullPath, "package.json");
        if (existsSync(manifestPath)) manifests.push(manifestPath);
      }
    }
  }
  return manifests;
}

const manifests = collectInstalledManifests(ROOT);
if (manifests.length === 0) throw new Error("No package is installed. Run `task install`.");
for (const manifestPath of manifests) {
  const pkg = JSON.parse(readFileSync(manifestPath, "utf8"));
  const license = normalizeLicense(pkg.license);
  if (!isSpdxAllowed(license)) {
    console.error(`${pkg.name ?? manifestPath} has the license ${license || "(missing)"}, which is not allowed here.`);
    process.exitCode = 1;
  }
}

// Verify that every package bundled into @wyrd-company/broam-hook has its standalone upstream license in LICENSES/
// and that the generated THIRD_PARTY_NOTICES.txt matches LICENSES/ verbatim.
const pkgDir = join(ROOT, "packages", "broam-hook");
const licensesDir = join(ROOT, "LICENSES");
const bundledFile = join(pkgDir, "dist", "bundled-packages.json");
const noticesFile = join(pkgDir, "dist", "THIRD_PARTY_NOTICES.txt");
const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

if (!Array.isArray(manifest.files) || !manifest.files.includes("THIRD_PARTY_NOTICES.txt")) {
  console.error("packages/broam-hook/package.json must list THIRD_PARTY_NOTICES.txt in files.");
  process.exitCode = 1;
}
if (!existsSync(bundledFile)) {
  console.error("packages/broam-hook/dist/bundled-packages.json is missing. Run `task build` first.");
  process.exitCode = 1;
} else if (!existsSync(noticesFile)) {
  console.error("packages/broam-hook/dist/THIRD_PARTY_NOTICES.txt is missing. Run `task build` first.");
  process.exitCode = 1;
} else {
  const normalize = (text) => text.replace(/\r\n/gu, "\n").trim();
  const notices = normalize(readFileSync(noticesFile, "utf8"));
  const bundled = JSON.parse(readFileSync(bundledFile, "utf8"));
  for (const [name, folder] of Object.entries(bundled)) {
    const dir = join(ROOT, folder);
    const pkgMeta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const licenseId = pkgMeta.license;
    const licenseName = existsSync(dir) ? readdirSync(dir).find((entry) => /^license(?:\..+)?$/iu.test(entry)) : undefined;
    if (!licenseName) {
      console.error(`Could not find upstream LICENSE file for bundled package "${name}" in ${dir}.`);
      process.exitCode = 1;
      continue;
    }
    const upstream = normalize(readFileSync(join(dir, licenseName), "utf8"));
    const repoLicenseFile = join(licensesDir, `${name}-${licenseId}.txt`);
    if (!existsSync(repoLicenseFile)) {
      console.error(`Missing standalone third-party license file LICENSES/${name}-${licenseId}.txt for bundled package "${name}".`);
      process.exitCode = 1;
      continue;
    }
    const repoLicense = normalize(readFileSync(repoLicenseFile, "utf8"));
    if (repoLicense !== upstream) {
      console.error(`LICENSES/${name}-${licenseId}.txt does not match upstream ${dir}/${licenseName}.`);
      process.exitCode = 1;
    }
    const header = `\n${name} (${licenseId})\n`;
    if (!notices.includes(header) || !notices.includes(repoLicense)) {
      console.error(`Generated THIRD_PARTY_NOTICES.txt is missing the heading or license text from LICENSES/${name}-${licenseId}.txt.`);
      process.exitCode = 1;
    }
  }
}
