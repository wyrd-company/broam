// Fails when an installed package has a license that does not go with Broam's Apache-2.0,
// or when @wyrd-company/broam-hook's THIRD_PARTY_NOTICES.txt is missing a bundled package's notice.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED = new Set(["0BSD", "Apache-2.0", "BlueOak-1.0.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT"]);
const ROOT = fileURLToPath(new URL("..", import.meta.url));

const found = JSON.parse(execFileSync("pnpm", ["licenses", "list", "--json"], { cwd: ROOT, encoding: "utf8" }));
const packages = Object.entries(found).flatMap(([license, list]) => list.map(({ name }) => ({ license, name })));
if (packages.length === 0) throw new Error("No package is installed. Run `task install`.");
const refused = packages.filter(({ license }) => !ALLOWED.has(license));
for (const { license, name } of refused) console.error(`${name} has the license ${license}, which is not allowed here.`);
if (refused.length > 0) process.exitCode = 1;

// Verify that every package bundled into @wyrd-company/broam-hook has its upstream license text in THIRD_PARTY_NOTICES.txt.
const pkgDir = join(ROOT, "packages", "broam-hook");
const bundledFile = join(pkgDir, "dist", "bundled-packages.json");
const noticesFile = join(pkgDir, "THIRD_PARTY_NOTICES.txt");
const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

if (!Array.isArray(manifest.files) || !manifest.files.includes("THIRD_PARTY_NOTICES.txt")) {
  console.error("packages/broam-hook/package.json must list THIRD_PARTY_NOTICES.txt in files.");
  process.exitCode = 1;
}
if (!existsSync(bundledFile)) {
  console.error("packages/broam-hook/dist/bundled-packages.json is missing. Run `task build` first.");
  process.exitCode = 1;
} else if (!existsSync(noticesFile)) {
  console.error("packages/broam-hook/THIRD_PARTY_NOTICES.txt is missing.");
  process.exitCode = 1;
} else {
  const normalize = (text) => text.replace(/\r\n/gu, "\n").trim();
  const notices = normalize(readFileSync(noticesFile, "utf8"));
  const bundled = JSON.parse(readFileSync(bundledFile, "utf8"));
  for (const name of bundled) {
    const dir = join(ROOT, "node_modules", name);
    const licenseName = existsSync(dir) ? readdirSync(dir).find((entry) => /^license(?:\..+)?$/iu.test(entry)) : undefined;
    if (!licenseName) {
      console.error(`Could not find upstream LICENSE file for bundled package "${name}" in ${dir}.`);
      process.exitCode = 1;
      continue;
    }
    const upstream = normalize(readFileSync(join(dir, licenseName), "utf8"));
    const header = `\n${name} (`;
    if (!notices.includes(header) || !notices.includes(upstream)) {
      console.error(`packages/broam-hook/THIRD_PARTY_NOTICES.txt is missing the heading or upstream license text of bundled package "${name}".`);
      process.exitCode = 1;
    }
  }
}
