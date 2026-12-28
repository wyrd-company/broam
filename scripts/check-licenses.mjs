// Fails when an installed package has a license that does not go with Broam's Apache-2.0. Needs no network.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ALLOWED = new Set(["0BSD", "Apache-2.0", "BlueOak-1.0.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT"]);

const found = JSON.parse(execFileSync("pnpm", ["licenses", "list", "--json"], { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" }));
const packages = Object.entries(found).flatMap(([license, list]) => list.map(({ name }) => ({ license, name })));
if (packages.length === 0) throw new Error("No package is installed. Run `task install`.");
const refused = packages.filter(({ license }) => !ALLOWED.has(license));
for (const { license, name } of refused) console.error(`${name} has the license ${license}, which is not allowed here.`);
if (refused.length > 0) process.exitCode = 1;
