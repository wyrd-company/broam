// Validates docs/user/ against the user documentation standard and wyrd.foo publishing contract:
// - docs/user/docs.yml structure, media, nav pages, and used-assets coverage
// - each page's front matter has only the fields that the contract allows
// - every relative link and heading fragment in docs/user/*.md resolves cleanly
// - no published page links into design folders (docs/specifications, docs/technical-designs, etc.)
// - the image and the expected output in the guides name the version of this release
// - docs/user/examples/compose.yml is valid YAML matching Broam's container contract
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { parse } from "yaml";

import { ROOT } from "./specifications.mjs";
import { guidesWith } from "./version-in-guides.mjs";

const DOCS_DIR = join(ROOT, "docs", "user");
/** The front matter that wyrd.foo takes. It refuses a page with any other field. */
const FRONT_MATTER = new Set(["title", "product", "order", "install", "relationships"]);
/** Headings that guides of earlier versions had, and that people may have linked. Each has to lead to its content still. */
const PUBLISHED_FRAGMENTS = {
  "budget-page": ["below-the-table", "notices-at-the-top"],
  "divide-the-week": ["limit-a-type-of-work"],
  "measure-only": ["environments-that-are-not-held-anyway", "hold-it-again", "only-measure-it"],
};
const FORBIDDEN_DESIGN_SEGMENTS = [
  "docs/specifications/",
  "docs/technical-designs/",
  "docs/concepts/",
  "docs/decisions/",
  "docs/terms/",
  "../specifications/",
  "../technical-designs/",
  "../concepts/",
  "../decisions/",
  "../terms/",
];

/** GitHub-style heading slug matching Markdown link fragments. */
function headingSlug(text) {
  return text
    .toLowerCase()
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/gu, "-");
}

/** Extract front matter YAML and body from a Markdown file. */
function splitFrontMatter(content, file) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(content);
  assert.ok(match !== null, `${file} is missing YAML front matter.`);
  return { meta: parse(match[1]), body: match[2] };
}

/** Strip fenced code blocks so we only scan prose headings and links. */
function withoutCodeFences(markdown) {
  return markdown.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gmu, "");
}

/** Collect all heading slugs and verify one H1 and no skipped heading levels. */
function headingsOf(body, file) {
  const prose = withoutCodeFences(body);
  const slugs = new Set();
  const counts = new Map();
  let h1Count = 0;
  let prevLevel = 0;
  for (const line of prose.split("\n")) {
    const match = /^(#{1,6})\s+(.+?)\s*$/u.exec(line);
    if (match === null) continue;
    const level = match[1].length;
    if (level === 1) h1Count += 1;
    if (prevLevel > 0 && level > prevLevel + 1) {
      assert.fail(`${file}: heading "${match[2]}" skips from H${prevLevel} to H${level}.`);
    }
    prevLevel = level;
    const base = headingSlug(match[2]);
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  assert.equal(h1Count, 1, `${file}: expected exactly 1 H1 heading, found ${h1Count}.`);
  return slugs;
}

/** Extract all Markdown links `[label](target)` outside code fences. */
function linksOf(body) {
  const prose = withoutCodeFences(body);
  const found = [];
  for (const match of prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)) {
    found.push(match[1]);
  }
  return found;
}

export function checkUserDocs() {
  const docsYmlPath = join(DOCS_DIR, "docs.yml");
  assert.ok(existsSync(docsYmlPath), "docs/user/docs.yml is missing.");
  const docsYml = parse(readFileSync(docsYmlPath, "utf8"));
  assert.equal(docsYml.schemaVersion, 1, "docs/user/docs.yml schemaVersion must be 1.");
  assert.ok(docsYml.products?.broam, "docs/user/docs.yml must define products.broam.");

  const product = docsYml.products.broam;
  checkGuideVersions(product.version);
  const navSlugs = [];
  for (const section of product.nav ?? []) {
    for (const group of section.groups ?? []) {
      for (const page of group.pages ?? []) navSlugs.push(page);
    }
  }
  assert.ok(navSlugs.length >= 2, "products.broam.nav must list at least setup and configuration pages.");
  assert.equal(new Set(navSlugs).size, navSlugs.length, "products.broam.nav contains duplicate page slugs.");

  const actualPages = readdirSync(DOCS_DIR)
    // The changelog of the docs release unit is data and not a page.
    .filter((name) => name.endsWith(".md") && name !== "CHANGELOG.md")
    .map((name) => name.slice(0, -3))
    .sort();
  assert.deepEqual([...navSlugs].sort(), actualPages, "docs/user/*.md pages must match products.broam.nav slugs.");

  const pageHeadings = new Map();
  const pageLinks = new Map();

  for (const slug of actualPages) {
    const filePath = join(DOCS_DIR, `${slug}.md`);
    const content = readFileSync(filePath, "utf8");
    const { meta, body } = splitFrontMatter(content, `docs/user/${slug}.md`);
    assert.equal(meta.product, "broam", `docs/user/${slug}.md front matter must set product: broam.`);
    assert.ok(typeof meta.title === "string" && meta.title.trim().length > 0, `docs/user/${slug}.md front matter must have a title.`);
    assert.deepEqual(Object.keys(meta).filter((field) => !FRONT_MATTER.has(field)), [], `docs/user/${slug}.md front matter has a field that wyrd.foo does not allow.`);
    pageHeadings.set(filePath, headingsOf(body, `docs/user/${slug}.md`));
    pageLinks.set(filePath, linksOf(body));
  }

  for (const [slug, fragments] of Object.entries(PUBLISHED_FRAGMENTS)) {
    for (const fragment of fragments) assert.ok(pageHeadings.get(join(DOCS_DIR, `${slug}.md`)).has(fragment), `docs/user/${slug}.md: a published link to #${fragment} leads nowhere.`);
  }

  const linkedAssets = new Set();

  for (const [filePath, links] of pageLinks.entries()) {
    const relPage = relative(ROOT, filePath);
    for (const target of links) {
      for (const forbidden of FORBIDDEN_DESIGN_SEGMENTS) {
        assert.ok(!target.includes(forbidden), `${relPage} links into a design folder: ${target}`);
      }
      if (/^(https?:|mailto:|#)/u.test(target)) {
        if (target.startsWith("#")) {
          const frag = target.slice(1);
          assert.ok(pageHeadings.get(filePath).has(frag), `${relPage}: broken local fragment #${frag}`);
        }
        continue;
      }
      const [rawPath, frag] = target.split("#");
      const resolved = resolve(dirname(filePath), rawPath);
      assert.ok(existsSync(resolved), `${relPage}: broken link target ${target}`);
      const relToDocs = normalize(relative(DOCS_DIR, resolved)).replaceAll("\\", "/");
      assert.ok(!relToDocs.startsWith(".."), `${relPage}: relative link escapes docs/user/: ${target}`);
      if (frag !== undefined) {
        const headings = pageHeadings.get(resolved);
        assert.ok(headings !== undefined, `${relPage}: fragment link points to non-Markdown file ${target}`);
        assert.ok(headings.has(frag), `${relPage}: broken fragment ${target}`);
      }
      if (!relToDocs.endsWith(".md")) linkedAssets.add(relToDocs);
    }
  }

  // The product's own logo, favicon and social image are used without a page linking them.
  for (const field of ["logo", "logo-dark", "favicon", "social-image"]) {
    if (product[field] !== undefined) linkedAssets.add(product[field]);
  }

  // The product page needs at least one picture, and each needs a caption.
  assert.ok(Array.isArray(product.media) && product.media.length > 0, "products.broam.media must have at least one item.");
  for (const { src, caption } of product.media) {
    assert.ok(typeof caption === "string" && caption.trim().length > 0, `products.broam.media ${src} must have a caption.`);
    linkedAssets.add(src);
  }

  // Verify every listed asset exists, is not a Markdown page, and is used by a page or the product (wyrd.foo used-assets rule).
  const assets = docsYml.assets ?? [];
  assert.ok(Array.isArray(assets) && assets.length > 0, "docs/user/docs.yml must list published assets.");
  assert.equal(new Set(assets).size, assets.length, "docs/user/docs.yml contains duplicate assets.");
  for (const asset of assets) {
    assert.ok(!asset.endsWith(".md"), `docs/user/docs.yml lists Markdown page in assets: ${asset}`);
    assert.ok(existsSync(join(DOCS_DIR, asset)), `docs/user/docs.yml lists missing asset: ${asset}`);
    assert.ok(linkedAssets.has(asset), `docs/user/docs.yml asset "${asset}" is not used by any docs/user/*.md page or by products.broam.`);
  }
  for (const used of linkedAssets) {
    assert.ok(assets.includes(used), `docs/user/docs.yml is missing used asset "${used}".`);
  }

  // Verify docs/user/examples/compose.yml is valid Compose YAML matching config-minimal.yml mounts and secrets.
  const composePath = join(DOCS_DIR, "examples", "compose.yml");
  assert.ok(existsSync(composePath), "docs/user/examples/compose.yml is missing.");
  const compose = parse(readFileSync(composePath, "utf8"));
  const minimalConfig = parse(readFileSync(join(DOCS_DIR, "examples", "config-minimal.yml"), "utf8"));
  checkComposeExample(compose, minimalConfig);
}

/** The guides install the image that they are published with. `read` gives a guide's text in a test. */
export function checkGuideVersions(version, read = (file) => readFileSync(join(ROOT, file), "utf8")) {
  for (const [file, expected] of Object.entries(guidesWith(version, read))) {
    assert.ok(read(file) === expected, `${file} names another version of Broam than ${version}. Run: node scripts/version-in-guides.mjs`);
  }
  // Each release moves the tag latest, and nothing may write a version into this file but Intentional.
  assert.doesNotMatch(read("docs/user/docs.yml"), /wyrd-company\/broam:\d/u, "docs/user/docs.yml names the image by a version, which no release can change. Use latest.");
  for (const name of readdirSync(DOCS_DIR).filter((file) => file.endsWith(".md") && file !== "CHANGELOG.md")) {
    for (const [image, named] of read(`docs/user/${name}`).matchAll(/ghcr\.io\/wyrd-company\/broam:(\d[\w.-]*)/gu)) assert.equal(named, version, `docs/user/${name} names the image ${image}. Name no version there, or add the place to scripts/version-in-guides.mjs.`);
  }
}

/** Resolve container paths mounted by a Compose service's `volumes` and `secrets` entries. */
export function checkComposeExample(compose, minimalConfig) {
  const broam = compose?.services?.broam;
  assert.ok(broam && typeof broam === "object", "compose.yml must define services.broam.");
  assert.match(String(broam.image ?? ""), /^ghcr\.io\/wyrd-company\/broam:/u, "compose.yml must use ghcr.io/wyrd-company/broam.");

  const volumeTargets = new Set();
  for (const entry of broam.volumes ?? []) {
    if (typeof entry === "string") {
      const parts = entry.split(":");
      if (parts.length >= 2) volumeTargets.add(parts[1]);
    } else if (entry && typeof entry === "object" && typeof entry.target === "string") {
      volumeTargets.add(entry.target);
    }
  }
  assert.ok(volumeTargets.has("/etc/broam/config.yml"), "compose.yml services.broam.volumes must mount /etc/broam/config.yml.");
  assert.ok(volumeTargets.has("/data"), "compose.yml services.broam.volumes must mount /data.");

  const expectedKeyPath = minimalConfig?.xolotl?.key?.file;
  assert.ok(typeof expectedKeyPath === "string" && expectedKeyPath.length > 0, "config-minimal.yml must set xolotl.key.file.");

  const secretTargets = new Map();
  for (const entry of broam.secrets ?? []) {
    if (typeof entry === "string") {
      secretTargets.set(`/run/secrets/${entry}`, entry);
    } else if (entry && typeof entry === "object" && typeof entry.source === "string") {
      const target = typeof entry.target === "string" ? (entry.target.startsWith("/") ? entry.target : `/run/secrets/${entry.target}`) : `/run/secrets/${entry.source}`;
      secretTargets.set(target, entry.source);
    }
  }

  const secretName = secretTargets.get(expectedKeyPath);
  const mountedAsVolume = volumeTargets.has(expectedKeyPath);
  assert.ok(
    secretName !== undefined || mountedAsVolume,
    `compose.yml services.broam must grant or mount ${expectedKeyPath} required by config-minimal.yml.`,
  );
  if (secretName !== undefined) {
    const def = compose.secrets?.[secretName];
    assert.ok(def && typeof def.file === "string" && def.file.length > 0, `compose.yml top-level secrets.${secretName} must declare a file.`);
  }
}

if (import.meta.main) {
  checkUserDocs();
  console.log("User documentation checks passed.");
}
