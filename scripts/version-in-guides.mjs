// Writes Broam's version, as package.json has it, where the guides name it: the image to install and the output
// to expect. The image, the hook and the plugin have to be of one version, so the guides name the one they are
// published with. version.yml runs this between `intentional apply` and the release's commit, and check-docs.mjs
// fails when a guide names another version. It uses Node.js alone, because nothing is installed at that step.
//
// It must not write a file that Intentional writes, such as docs/user/docs.yml, package.json or a changelog:
// `intentional verify` then refuses the release, after its tags are pushed. rehearse-release.mjs tries that.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = new URL("../", import.meta.url);
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;

/** Each place in the guides that names the version: the file, and the text before and after it. */
const PLACES = [
  ["docs/user/examples/compose.yml", "image: ghcr.io/wyrd-company/broam:", ""],
  ["docs/user/setup.md", "image: ghcr.io/wyrd-company/broam:", ""],
  ["docs/user/setup.md", "broam ", ""],
  ["docs/user/setup.md", "✓ Broam ", " at https://broam.example.com"],
];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
export const releaseVersion = () => JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")).version;

/** The guides with the version in every place. Throws when a place is gone or is there twice. */
export function guidesWith(version, read = (file) => readFileSync(new URL(file, ROOT), "utf8")) {
  const guides = {};
  for (const [file, before, after] of PLACES) {
    const text = guides[file] ?? read(file);
    const place = new RegExp(`^( *)${escape(before)}${VERSION}${escape(after)}$`, "gmu");
    const found = text.match(place)?.length ?? 0;
    if (found !== 1) throw new Error(`${file} has ${found} lines "${before}<version>${after}" and should have one. Change the guide or PLACES in scripts/version-in-guides.mjs.`);
    guides[file] = text.replace(place, (_, indent) => `${indent}${before}${version}${after}`);
  }
  return guides;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = releaseVersion();
  for (const [file, text] of Object.entries(guidesWith(version))) writeFileSync(new URL(file, ROOT), text);
  console.log(`The guides name Broam ${version}.`);
}
