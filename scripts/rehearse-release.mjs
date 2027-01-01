// Goes through a release on a copy of HEAD, as far as it is decided in Git: the cut with its tags, `intentional verify` and the notes, and the end. The claim is left out, because it is about two runs of one release. It runs the release chain's own scripts with what version.yml passes to them, against a local origin, and publishes nothing. A release that cannot be verified is found here, and not after its tags are pushed.
//
// It rehearses what is pending, then a release of Broam, one of the documentation alone, and one of both, each after the one before.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import { ROOT } from "./specifications.mjs";

// CI installs them, so there a missing one fails the rehearsal. The Dev Container has neither.
if (process.env.CI === undefined && ["intentional", "yq"].some((tool) => spawnSync(tool, ["--version"]).error !== undefined)) {
  console.log("SKIPPED the rehearsal of a release, which needs intentional and yq. CI runs it.");
  process.exit(0);
}

const CHAIN = ".github/actions/intentional-release";
const work = mkdtempSync(join(tmpdir(), "broam-release-"));
const origin = join(work, "origin.git");
const tree = join(work, "tree");

function run(command, args, { cwd = tree, env = {} } = {}) {
  try {
    return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } }).trim();
  } catch (error) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${error.stdout}${error.stderr}`);
  }
}
const git = (...args) => run("git", args);

/** Runs a script of the chain and gives what it writes to GITHUB_OUTPUT. */
function chain(script, args, env = {}) {
  const outputs = join(work, "outputs");
  writeFileSync(outputs, "");
  run("bash", [join(CHAIN, script), ...args], { env: { GITHUB_OUTPUT: outputs, GITHUB_REPOSITORY: "wyrd-company/broam", GH_TOKEN: "none", PATH: `${join(work, "bin")}:${process.env.PATH}`, ...env } });
  const text = readFileSync(outputs, "utf8");
  return {
    ...Object.fromEntries([...text.matchAll(/^([\w-]+)=(.*)$/gmu)].map(([, name, value]) => [name, value])),
    ...Object.fromEntries([...text.matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n\2$/gmu)].map(([, name, , value]) => [name, value])),
  };
}

function release(what, intents) {
  mkdirSync(join(tree, ".intentional/intents"), { recursive: true });
  for (const unit of intents) writeFileSync(join(tree, `.intentional/intents/rehearsal-${unit}.md`), `---\n${unit}: patch\n---\n\n**A rehearsal.** Nothing changes.\n`);
  if (intents.length > 0) {
    git("add", ".intentional/intents");
    git("commit", "--quiet", "--message", `test: rehearse ${what}`);
    git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  }

  const { jobs } = parse(readFileSync(join(tree, ".github/workflows/version.yml"), "utf8"));
  const given = jobs.cut.steps.find(({ id }) => id === "cut").with;
  const { release: tag, plan } = chain("cut/cut.sh", [given.route, "main", join(work, "cut")], { AFTER_APPLY: given["after-apply"] ?? "", GITHUB_EVENT_NAME: "workflow_run", GITHUB_RUN_ID: "", GITHUB_RUN_ATTEMPT: "1" });
  assert.ok(tag, `${what}: the cut started no release.`);

  assert.equal(JSON.parse(plan).units[0].tag, tag, `${what}: the plan begins with another release unit than the run.`);
  const { units, notes } = chain("describe/describe.sh", [tag, join(work, "describe")]);
  assert.ok(readFileSync(notes, "utf8").trim().length > 0, `${what}: the release has no notes.`);

  // The release's commit passes the check of the guides too. CI does not run on it.
  symlinkSync(join(ROOT, "node_modules"), join(tree, "node_modules"));
  run("node", ["scripts/check-docs.mjs"]);
  rmSync(join(tree, "node_modules"));

  chain("release/end.sh", [tag, "main"], { GITHUB_SHA: git("rev-parse", "HEAD") });
  assert.equal(git("ls-remote", "origin", "refs/heads/intentional-release/*", "refs/intentional-release/*"), "", `${what}: the release's marks are left.`);
  console.log(`${what}: ${JSON.parse(units).map(({ id, version }) => `${id} ${version}`).join(", ")} can be released.`);
}

try {
  run("git", ["clone", "--quiet", "--bare", ROOT, origin], { cwd: ROOT });
  run("git", ["branch", "--force", "main", run("git", ["rev-parse", "HEAD"], { cwd: ROOT })], { cwd: origin });
  run("git", ["clone", "--quiet", "--branch", "main", origin, tree], { cwd: ROOT });
  git("config", "user.name", "Rehearsal");
  git("config", "user.email", "rehearsal@example.invalid");
  git("config", "commit.gpgsign", "false");
  // The end of a release asks GitHub to start the next cut.
  mkdirSync(join(work, "bin"));
  writeFileSync(join(work, "bin/gh"), "#!/bin/sh\necho '{}'\n");
  chmodSync(join(work, "bin/gh"), 0o755);

  const pending = JSON.parse(run("intentional", ["status", "--json"])).intents.length;
  if (pending > 0) release("What is pending", []);
  release("Broam", ["broam"]);
  release("The documentation alone", ["broam-docs"]);
  release("Both", ["broam", "broam-docs"]);
} finally {
  rmSync(work, { recursive: true, force: true });
}
