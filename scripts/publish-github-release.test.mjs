// Runs the step that makes a GitHub Release public with a stand-in for `gh` that keeps one release, and then the
// script with which the release chain does the same after its hooks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, suite, test } from "node:test";

import { ROOT } from "./specifications.mjs";

const TAG = "0.1.0";
const STAGED = { npm: ["wyrd-company-broam-hook-0.1.0.tgz", "wyrd-company-kiroshi-plugin-broam-0.1.0.tgz"], ghcr: ["intentional-release-ghcr-image.json"] };
const names = Object.values(STAGED).flat();

/** Answers what the scripts ask of `gh`, and fails at one deletion when told to. */
const GH = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const { STAND_IN: file } = process.env;
const release = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const said = args.join(" ");
release.asked.push(said);
let code = 0;
if (args[1] === "view" && said.includes("tagName")) {
  console.error("release not found");
  code = 1;
} else if (args[1] === "view") console.log(JSON.stringify({ isDraft: release.isDraft, assets: release.assets.map((name) => ({ name })) }));
else if (args[1] === "delete-asset" && args.at(-1) === release.failsAt) code = 1;
else if (args[1] === "delete-asset") release.assets = release.assets.filter((name) => name !== args.at(-1));
else if (args[1] === "edit" && args.includes("--draft=false")) {
  release.publicWith = [...release.assets];
  release.isDraft = false;
} else code = 2;
writeFileSync(file, JSON.stringify(release));
process.exit(code);
`;

suite("the GitHub Release of a version", () => {
  let folder;
  let standIn;
  const release = () => JSON.parse(readFileSync(standIn, "utf8"));
  const given = (rest) => writeFileSync(standIn, JSON.stringify({ isDraft: true, assets: [...names], asked: [], publicWith: null, failsAt: null, ...rest }));
  const run = (script, args, more = {}) =>
    spawnSync("bash", [join(ROOT, script), ...args], {
      encoding: "utf8",
      env: { PATH: `${folder}/bin:${dirname(process.execPath)}:${process.env.PATH}`, STAND_IN: standIn, GITHUB_REPOSITORY: "example/broam", GH_TOKEN: "none", PLAN: JSON.stringify({ units: [{ tag: TAG, version: TAG }] }), ...more },
    });
  /** The step of the hook. */
  const publish = () => run("scripts/publish-github-release.sh", [TAG, join(folder, "files")]);
  /** The last job of the release chain, which runs once every hook has succeeded. */
  const finish = () => run(".github/actions/intentional-release/staged/publish-notes.sh", [TAG], { STAGED: JSON.stringify({ targets: Object.fromEntries(Object.entries(STAGED).map(([target, files]) => [target, { files: files.map((name) => ({ name })) }])) }) });

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "broam-release-"));
    standIn = join(folder, "release.json");
    mkdirSync(join(folder, "bin"));
    writeFileSync(join(folder, "bin/gh"), GH, { mode: 0o755 });
    for (const [target, files] of Object.entries(STAGED)) {
      mkdirSync(join(folder, "files", target), { recursive: true });
      for (const name of files) writeFileSync(join(folder, "files", target, name), name);
    }
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  test("becomes public without what the build staged, and keeps what somebody attached", () => {
    given({ assets: [...names, "a-note.txt"] });
    assert.equal(publish().status, 0);
    assert.deepEqual([release().isDraft, release().publicWith], [false, ["a-note.txt"]]);
  });

  test("is left as it is by a rerun after the documentation failed, and by the end of the release", () => {
    given();
    assert.equal(publish().status, 0);
    const before = release();
    for (const again of [publish, finish]) {
      assert.equal(again().status, 0);
      assert.deepEqual([release().isDraft, release().assets, release().publicWith], [false, [], before.publicWith]);
    }
    assert.equal(release().asked.filter((said) => said.includes("--draft=false")).length, 1);
  });

  test("stays a draft when a file cannot be removed, and a rerun removes the rest first", () => {
    given({ failsAt: names[0] });
    assert.notEqual(publish().status, 0);
    assert.deepEqual([release().isDraft, release().publicWith], [true, null]);
    writeFileSync(standIn, JSON.stringify({ ...release(), failsAt: null }));
    assert.equal(publish().status, 0);
    assert.deepEqual([release().isDraft, release().publicWith], [false, []]);
  });

  test("loses staged files that it became public with", () => {
    given({ isDraft: false });
    assert.equal(publish().status, 0);
    assert.deepEqual(release().assets, []);
  });

  test("stays a draft when nobody knows what the build staged", () => {
    given();
    rmSync(join(folder, "files"), { recursive: true });
    assert.notEqual(publish().status, 0);
    assert.equal(release().isDraft, true);
  });
});
