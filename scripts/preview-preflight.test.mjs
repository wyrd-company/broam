// End-to-end tests for scripts/preview-preflight.mjs against real local HTTP
// stand-in servers for GHCR, GitHub Packages npm, and the GitHub Packages API.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PREFLIGHT_SCRIPT = join(REPO_ROOT, "scripts", "preview-preflight.mjs");
const BUILD_PLUGIN_SCRIPT = join(REPO_ROOT, "scripts", "build-plugin.mjs");
const PREVIEW_WORKFLOW = join(REPO_ROOT, ".github", "workflows", "preview.yml");

const THIS_SHA = "1111111111111111111111111111111111111111";
const OTHER_SHA = "2222222222222222222222222222222222222222";
const PKG_NAME = "@wyrd-company/kiroshi-plugin-broam";
const IMAGE_REPO = "wyrd-company/broam";

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

function makeTarballFixture(dir, name = "wyrd-company-kiroshi-plugin-broam-0.1.0-preview.2.tgz") {
  const filePath = join(dir, name);
  const bytes = Buffer.from(`fixture-tarball:${name}:${THIS_SHA}\n`, "utf8");
  writeFileSync(filePath, bytes);
  return {
    filePath,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    shasum: createHash("sha1").update(bytes).digest("hex"),
  };
}

function assertOnlyGetRequests(...standIns) {
  for (const srv of standIns) {
    const nonGet = srv.requests.filter((r) => r.method !== "GET");
    assert.deepEqual(nonGet, [], `preflight must only send GET requests, saw ${JSON.stringify(nonGet)}`);
  }
}

function createGhcrStandIn(state) {
  const requests = [];
  const server = startServer((req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host}`);
    requests.push({ method: req.method, path: reqUrl.pathname + reqUrl.search, auth: req.headers.authorization ?? "" });

    if (state.hang) {
      return; // Intentionally never answer so timeout handling is exercised.
    }
    if (state.statusOverride) {
      res.writeHead(state.statusOverride, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ code: "UNAVAILABLE" }] }));
      return;
    }

    if (reqUrl.pathname === "/token") {
      const scope = reqUrl.searchParams.get("scope") ?? "";
      if (scope.includes(":pull,push") && state.denyPush) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errors: [{ code: "DENIED", message: "push denied" }] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: `bearer-for-${scope}` }));
      return;
    }

    if (reqUrl.pathname === "/v2/") {
      res.writeHead(401, {
        "WWW-Authenticate": `Bearer realm="http://${req.headers.host}/token",service="ghcr.io"`,
      });
      res.end();
      return;
    }

    if (!req.headers.authorization?.startsWith("Bearer ")) {
      res.writeHead(401, {
        "WWW-Authenticate": `Bearer realm="http://${req.headers.host}/token",service="ghcr.io",scope="repository:${IMAGE_REPO}:pull"`,
      });
      res.end();
      return;
    }

    if (reqUrl.pathname === `/v2/${IMAGE_REPO}/tags/list`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: IMAGE_REPO, tags: Object.keys(state.images ?? {}) }));
      return;
    }

    const manifestMatch = /^\/v2\/wyrd-company\/broam\/manifests\/(.+)$/u.exec(reqUrl.pathname);
    if (manifestMatch) {
      if (state.manifestStatusOverride) {
        res.writeHead(state.manifestStatusOverride, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ errors: [{ code: "UNAVAILABLE" }] }));
        return;
      }
      const ref = decodeURIComponent(manifestMatch[1]);
      if (state.images && Object.prototype.hasOwnProperty.call(state.images, ref)) {
        const image = state.images[ref];
        if (image.singleManifest) {
          res.writeHead(200, { "Content-Type": "application/vnd.oci.image.manifest.v1+json" });
          res.end(JSON.stringify({ config: { digest: `sha256:cfg-${ref}-single` } }));
          return;
        }
        const manifests = image.platforms.map((p, idx) => ({
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: `sha256:plat-${ref}-${idx}`,
          platform: { os: "linux", architecture: p.arch },
        }));
        manifests.push({
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: `sha256:attest-${ref}`,
          annotations: { "vnd.docker.reference.type": "attestation-manifest" },
          platform: { os: "unknown", architecture: "unknown" },
        });
        res.writeHead(200, { "Content-Type": "application/vnd.oci.image.index.v1+json" });
        res.end(JSON.stringify({ schemaVersion: 2, manifests }));
        return;
      }

      const platMatch = /^sha256:plat-(.+)-(\d+)$/u.exec(ref);
      if (platMatch && state.images?.[platMatch[1]]) {
        res.writeHead(200, { "Content-Type": "application/vnd.oci.image.manifest.v1+json" });
        res.end(JSON.stringify({ config: { digest: `sha256:cfg-${platMatch[1]}-${platMatch[2]}` } }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ code: "MANIFEST_UNKNOWN" }] }));
      return;
    }

    const blobMatch = /^\/v2\/wyrd-company\/broam\/blobs\/(.+)$/u.exec(reqUrl.pathname);
    if (blobMatch) {
      const digest = blobMatch[1];
      const singleMatch = /^sha256:cfg-(.+)-single$/u.exec(digest);
      if (singleMatch && state.images?.[singleMatch[1]]) {
        const rev = state.images[singleMatch[1]].revision;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ config: { Labels: rev ? { "org.opencontainers.image.revision": rev } : {} } }));
        return;
      }
      const platCfgMatch = /^sha256:cfg-(.+)-(\d+)$/u.exec(digest);
      if (platCfgMatch && state.images?.[platCfgMatch[1]]) {
        const plat = state.images[platCfgMatch[1]].platforms[Number(platCfgMatch[2])];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ config: { Labels: plat.revision ? { "org.opencontainers.image.revision": plat.revision } : {} } }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ code: "BLOB_UNKNOWN" }] }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  return server.then((srv) => ({ ...srv, requests }));
}

function createNpmStandIn(state) {
  const requests = [];
  const server = startServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method, path: req.url, body: bodyText });

      if (state.hang) {
        return;
      }
      if (state.statusOverride) {
        res.writeHead(state.statusOverride, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "registry unavailable" }));
        return;
      }

      if (req.method === "GET") {
        if (state.denyRead) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Permission permission_denied: read_package" }));
          return;
        }
        if (state.packageExists === false) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not Found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: PKG_NAME, versions: state.versions ?? {} }));
        return;
      }

      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Write methods are forbidden in preflight" }));
    });
  });
  return server.then((srv) => ({ ...srv, requests }));
}

function createGithubApiStandIn(state) {
  const requests = [];
  const server = startServer((req, res) => {
    requests.push({ method: req.method, path: req.url });
    if (state.hang) return;
    if (state.statusOverride) {
      res.writeHead(state.statusOverride, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "error" }));
      return;
    }
    if (state.packageExists === false) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    const repository = state.linkedRepository === null
      ? null
      : { full_name: state.linkedRepository ?? "wyrd-company/broam" };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        name: "kiroshi-plugin-broam",
        package_type: "npm",
        html_url: "https://github.com/orgs/wyrd-company/packages/npm/package/kiroshi-plugin-broam",
        repository,
      }),
    );
  });
  return server.then((srv) => ({ ...srv, requests }));
}

async function runCli({
  version = "0.1.0-preview.2",
  revision = THIS_SHA,
  tarballPath,
  ghcrUrl,
  npmUrl,
  githubApiUrl,
  outputPath,
  timeoutMs = 2000,
}) {
  const args = [
    PREFLIGHT_SCRIPT,
    "--version",
    version,
    "--revision",
    revision,
    "--repository",
    "wyrd-company/broam",
    "--image",
    IMAGE_REPO,
    "--package",
    PKG_NAME,
    "--tarball",
    tarballPath,
    "--ghcr-url",
    ghcrUrl,
    "--npm-url",
    npmUrl,
    "--github-api-url",
    githubApiUrl,
    "--timeout-ms",
    String(timeoutMs),
  ];
  if (outputPath) {
    args.push("--github-output", outputPath);
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      env: { ...process.env, GH_TOKEN: "test-token", GITHUB_ACTOR: "wyrd-bot" },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

test("nothing there in either registry allows both pushes using strictly read-only GET requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const outputPath = join(dir, "github-output");
  const ghcr = await createGhcrStandIn({ images: {} });
  const npm = await createNpmStandIn({ packageExists: true, versions: {} });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  try {
    const res = await runCli({
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npm.url,
      githubApiUrl: api.url,
      outputPath,
    });
    assert.equal(res.code, 0, res.stderr);
    const summary = JSON.parse(res.stdout.trim());
    assert.equal(summary.pushImage, true);
    assert.equal(summary.pushPlugin, true);
    const ghOutput = readFileSync(outputPath, "utf8");
    assert.match(ghOutput, /^push-image=true$/mu);
    assert.match(ghOutput, /^push-plugin=true$/mu);
    assertOnlyGetRequests(ghcr, npm, api);
  } finally {
    await Promise.all([ghcr.close(), npm.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("image already there from this commit skips image push and allows plugin push", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const outputPath = join(dir, "github-output");
  const ghcr = await createGhcrStandIn({
    images: {
      "0.1.0-preview.2": {
        platforms: [
          { arch: "amd64", revision: THIS_SHA },
          { arch: "arm64", revision: THIS_SHA },
        ],
      },
    },
  });
  const npm = await createNpmStandIn({ packageExists: true, versions: {} });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  try {
    const res = await runCli({
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npm.url,
      githubApiUrl: api.url,
      outputPath,
    });
    assert.equal(res.code, 0, res.stderr);
    const summary = JSON.parse(res.stdout.trim());
    assert.equal(summary.image, "same-commit");
    assert.equal(summary.plugin, "absent");
    assert.equal(summary.pushImage, false);
    assert.equal(summary.pushPlugin, true);
    const ghOutput = readFileSync(outputPath, "utf8");
    assert.match(ghOutput, /^push-image=false$/mu);
    assert.match(ghOutput, /^push-plugin=true$/mu);
    assertOnlyGetRequests(ghcr, npm, api);
  } finally {
    await Promise.all([ghcr.close(), npm.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plugin already there from this commit (via gitHead or tarball digest) skips plugin push and allows image push", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcr = await createGhcrStandIn({ images: {} });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  // Case 1: matches via gitHead
  const npmGitHead = await createNpmStandIn({
    packageExists: true,
    versions: {
      "0.1.0-preview.2": {
        gitHead: THIS_SHA,
        dist: { integrity: "sha512-different-repack-hash" },
      },
    },
  });
  // Case 2: matches via tarball integrity when gitHead is absent
  const npmDigest = await createNpmStandIn({
    packageExists: true,
    versions: {
      "0.1.0-preview.2": {
        dist: { integrity: tarball.integrity, shasum: tarball.shasum },
      },
    },
  });

  try {
    for (const npm of [npmGitHead, npmDigest]) {
      const res = await runCli({
        tarballPath: tarball.filePath,
        ghcrUrl: ghcr.url,
        npmUrl: npm.url,
        githubApiUrl: api.url,
      });
      assert.equal(res.code, 0, res.stderr);
      const summary = JSON.parse(res.stdout.trim());
      assert.equal(summary.image, "absent");
      assert.equal(summary.plugin, "same-commit");
      assert.equal(summary.pushImage, true);
      assert.equal(summary.pushPlugin, false);
      assertOnlyGetRequests(ghcr, npm, api);
    }
  } finally {
    await Promise.all([ghcr.close(), npmGitHead.close(), npmDigest.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("image from another commit refuses before any push and reports next free preview number", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const outputPath = join(dir, "github-output");
  const ghcr = await createGhcrStandIn({
    images: {
      "0.1.0-preview.1": {
        platforms: [
          { arch: "amd64", revision: OTHER_SHA },
          { arch: "arm64", revision: OTHER_SHA },
        ],
      },
      "0.1.0-preview.3": {
        platforms: [{ arch: "amd64", revision: OTHER_SHA }],
      },
    },
  });
  const npm = await createNpmStandIn({
    packageExists: true,
    versions: {
      "0.1.0-preview.1": { gitHead: OTHER_SHA },
      "0.1.0-preview.2": { gitHead: OTHER_SHA },
    },
  });
  const npmEmpty = await createNpmStandIn({ packageExists: true, versions: {} });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  try {
    const resBoth = await runCli({
      version: "0.1.0-preview.1",
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npm.url,
      githubApiUrl: api.url,
      outputPath,
    });
    assert.notEqual(resBoth.code, 0);
    assert.match(resBoth.stderr, /another build/u);
    assert.match(resBoth.stderr, /never overwritten/u);
    assert.match(resBoth.stderr, /Next free preview number: 4 \(0\.1\.0-preview\.4\)/u);

    const resImageOnly = await runCli({
      version: "0.1.0-preview.1",
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npmEmpty.url,
      githubApiUrl: api.url,
    });
    assert.notEqual(resImageOnly.code, 0);
    assert.match(resImageOnly.stderr, /GHCR image .* already exists from another build/u);
    assert.match(resImageOnly.stderr, /Next free preview number: 4 \(0\.1\.0-preview\.4\)/u);
    assertOnlyGetRequests(ghcr, npm, npmEmpty, api);
  } finally {
    await Promise.all([ghcr.close(), npm.close(), npmEmpty.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plugin from another commit refuses before any push even when image is absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcr = await createGhcrStandIn({ images: {} });
  const npmDiffGitHead = await createNpmStandIn({
    packageExists: true,
    versions: {
      "0.1.0-preview.2": { gitHead: OTHER_SHA, dist: { integrity: tarball.integrity } },
    },
  });
  const npmDiffDigest = await createNpmStandIn({
    packageExists: true,
    versions: {
      "0.1.0-preview.2": { dist: { integrity: "sha512-someone-else" } },
    },
  });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  try {
    for (const npm of [npmDiffGitHead, npmDiffDigest]) {
      const res = await runCli({
        version: "0.1.0-preview.2",
        tarballPath: tarball.filePath,
        ghcrUrl: ghcr.url,
        npmUrl: npm.url,
        githubApiUrl: api.url,
      });
      assert.notEqual(res.code, 0);
      assert.match(res.stderr, /already exists from another build/u);
      assert.match(res.stderr, /Next free preview number: 3 \(0\.1\.0-preview\.3\)/u);
      assertOnlyGetRequests(ghcr, npm, api);
    }
  } finally {
    await Promise.all([ghcr.close(), npmDiffGitHead.close(), npmDiffDigest.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mixed or missing image revision label refuses overwrite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcr = await createGhcrStandIn({
    images: {
      "0.1.0-preview.2": {
        platforms: [
          { arch: "amd64", revision: THIS_SHA },
          { arch: "arm64", revision: OTHER_SHA },
        ],
      },
    },
  });
  const npm = await createNpmStandIn({ packageExists: true, versions: {} });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  try {
    const res = await runCli({
      version: "0.1.0-preview.2",
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npm.url,
      githubApiUrl: api.url,
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /another build/u);
    assert.match(res.stderr, /0\.1\.0-preview\.3/u);
    assertOnlyGetRequests(ghcr, npm, api);
  } finally {
    await Promise.all([ghcr.close(), npm.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readable plugin package linked to another repository or unlinked proceeds to publish with settings URL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcr = await createGhcrStandIn({ images: {} });
  const npm = await createNpmStandIn({ packageExists: true, versions: {} });
  const apiOtherRepo = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/kiroshi-plugins" });
  const apiUnlinked = await createGithubApiStandIn({ packageExists: true, linkedRepository: null });

  try {
    for (const [label, api] of [
      ["other repo", apiOtherRepo],
      ["unlinked", apiUnlinked],
    ]) {
      const outputPath = join(dir, `github-output-${label.replace(/\s+/gu, "-")}`);
      const res = await runCli({
        tarballPath: tarball.filePath,
        ghcrUrl: ghcr.url,
        npmUrl: npm.url,
        githubApiUrl: api.url,
        outputPath,
      });
      assert.equal(res.code, 0, `expected readable ${label} package to proceed: ${res.stderr}`);
      const summary = JSON.parse(res.stdout.trim());
      assert.equal(summary.pushPlugin, true);
      assert.equal(summary.pushImage, true);
      assert.equal(summary.settingsUrl, "https://github.com/orgs/wyrd-company/packages/npm/package/kiroshi-plugin-broam/settings");
      const ghOutput = readFileSync(outputPath, "utf8");
      assert.match(ghOutput, /^push-plugin=true$/mu);
      assert.match(ghOutput, /^push-image=true$/mu);
      assert.match(
        ghOutput,
        /^settings-url=https:\/\/github\.com\/orgs\/wyrd-company\/packages\/npm\/package\/kiroshi-plugin-broam\/settings$/mu,
      );
      assertOnlyGetRequests(ghcr, npm, api);
    }
  } finally {
    await Promise.all([ghcr.close(), npm.close(), apiOtherRepo.close(), apiUnlinked.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unreadable plugin package (API 403, API 404 for existing package, or npm GET 403) refuses with Manage Actions access instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcr = await createGhcrStandIn({ images: {} });
  const npmOk = await createNpmStandIn({ packageExists: true, versions: {} });
  const npm403 = await createNpmStandIn({ denyRead: true });
  const apiOk = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });
  const api403 = await createGithubApiStandIn({ statusOverride: 403 });
  const api404 = await createGithubApiStandIn({ packageExists: false });

  try {
    for (const [label, npm, api] of [
      ["API 403", npmOk, api403],
      ["API 404 for existing package", npmOk, api404],
      ["npm GET 403", npm403, apiOk],
    ]) {
      const res = await runCli({
        tarballPath: tarball.filePath,
        ghcrUrl: ghcr.url,
        npmUrl: npm.url,
        githubApiUrl: api.url,
      });
      assert.notEqual(res.code, 0, `expected refusal for ${label}`);
      assert.match(res.stderr, /packages\/npm\/package\/kiroshi-plugin-broam\/settings/u);
      assert.match(res.stderr, /Manage Actions access/u);
      assert.match(res.stderr, /wyrd-company\/broam/u);
      assert.match(res.stderr, /Write/u);
      assertOnlyGetRequests(ghcr, npm, api);
    }
  } finally {
    await Promise.all([ghcr.close(), npmOk.close(), npm403.close(), apiOk.close(), api403.close(), api404.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GHCR push denial refuses before any push", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcr = await createGhcrStandIn({ images: {}, denyPush: true });
  const npm = await createNpmStandIn({ packageExists: true, versions: {} });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  try {
    const res = await runCli({
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npm.url,
      githubApiUrl: api.url,
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /GHCR denied/u);
    assertOnlyGetRequests(ghcr, npm, api);
  } finally {
    await Promise.all([ghcr.close(), npm.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry or API that does not answer (timeout or 5xx) fails closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcrOk = await createGhcrStandIn({ images: {} });
  const ghcrHang = await createGhcrStandIn({ hang: true });
  const ghcr503 = await createGhcrStandIn({ manifestStatusOverride: 503 });
  const npmOk = await createNpmStandIn({ packageExists: true, versions: {} });
  const npmHang = await createNpmStandIn({ hang: true });
  const npm502 = await createNpmStandIn({ statusOverride: 502 });
  const apiOk = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });
  const apiHang = await createGithubApiStandIn({ hang: true });
  const api503 = await createGithubApiStandIn({ statusOverride: 503 });

  try {
    const cases = [
      { label: "GHCR timeout", ghcrUrl: ghcrHang.url, npmUrl: npmOk.url, apiUrl: apiOk.url, pattern: /GHCR did not answer/u },
      { label: "GHCR 503", ghcrUrl: ghcr503.url, npmUrl: npmOk.url, apiUrl: apiOk.url, pattern: /GHCR manifest lookup failed.*HTTP 503/u },
      { label: "npm timeout", ghcrUrl: ghcrOk.url, npmUrl: npmHang.url, apiUrl: apiOk.url, pattern: /GitHub Packages npm registry did not answer/u },
      { label: "npm 502", ghcrUrl: ghcrOk.url, npmUrl: npm502.url, apiUrl: apiOk.url, pattern: /GitHub Packages npm registry answered HTTP 502/u },
      { label: "API timeout", ghcrUrl: ghcrOk.url, npmUrl: npmOk.url, apiUrl: apiHang.url, pattern: /GitHub Packages API did not answer/u },
      { label: "API 503", ghcrUrl: ghcrOk.url, npmUrl: npmOk.url, apiUrl: api503.url, pattern: /GitHub Packages API answered HTTP 503/u },
    ];
    for (const c of cases) {
      const res = await runCli({
        tarballPath: tarball.filePath,
        ghcrUrl: c.ghcrUrl,
        npmUrl: c.npmUrl,
        githubApiUrl: c.apiUrl,
        timeoutMs: 200,
      });
      assert.notEqual(res.code, 0, `expected failure for ${c.label}`);
      assert.match(res.stderr, c.pattern, `unexpected stderr for ${c.label}: ${res.stderr}`);
    }
    assertOnlyGetRequests(ghcrOk, ghcrHang, ghcr503, npmOk, npmHang, npm502, apiOk, apiHang, api503);
  } finally {
    await Promise.all([
      ghcrOk.close(),
      ghcrHang.close(),
      ghcr503.close(),
      npmOk.close(),
      npmHang.close(),
      npm502.close(),
      apiOk.close(),
      apiHang.close(),
      api503.close(),
    ]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both already there from this commit skips both pushes without reading GitHub Packages API", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const outputPath = join(dir, "github-output");
  const ghcr = await createGhcrStandIn({
    images: {
      "0.1.0-preview.2": {
        platforms: [
          { arch: "amd64", revision: THIS_SHA },
          { arch: "arm64", revision: THIS_SHA },
        ],
      },
    },
  });
  const npm = await createNpmStandIn({
    packageExists: true,
    versions: {
      "0.1.0-preview.2": { gitHead: THIS_SHA },
    },
  });
  const api = await createGithubApiStandIn({ packageExists: true, linkedRepository: "wyrd-company/broam" });

  try {
    const res = await runCli({
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npm.url,
      githubApiUrl: api.url,
      outputPath,
    });
    assert.equal(res.code, 0, res.stderr);
    const summary = JSON.parse(res.stdout.trim());
    assert.equal(summary.pushImage, false);
    assert.equal(summary.pushPlugin, false);
    assert.equal(api.requests.length, 0);
    assertOnlyGetRequests(ghcr, npm, api);
  } finally {
    await Promise.all([ghcr.close(), npm.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("brand-new plugin package (404 on both npm and GitHub Packages API) allows both pushes read-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-preflight-"));
  const tarball = makeTarballFixture(dir);
  const ghcr = await createGhcrStandIn({ images: {} });
  const npm = await createNpmStandIn({ packageExists: false });
  const api = await createGithubApiStandIn({ packageExists: false });

  try {
    const ok = await runCli({
      tarballPath: tarball.filePath,
      ghcrUrl: ghcr.url,
      npmUrl: npm.url,
      githubApiUrl: api.url,
    });
    assert.equal(ok.code, 0, ok.stderr);
    const summary = JSON.parse(ok.stdout.trim());
    assert.equal(summary.pushImage, true);
    assert.equal(summary.pushPlugin, true);
    assertOnlyGetRequests(ghcr, npm, api);
  } finally {
    await Promise.all([ghcr.close(), npm.close(), api.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preview.yml runs preflight first, publishes plugin before pushing image, and keeps Manage Actions access guidance", () => {
  const yml = readFileSync(PREVIEW_WORKFLOW, "utf8");
  const preflightIdx = yml.indexOf("name: Preflight preview image and plugin registries");
  const publishPluginIdx = yml.indexOf("name: Publish preview plugin to GitHub Packages");
  const pushImageIdx = yml.indexOf("name: Push multi-arch preview image (never tagged latest)");
  assert.ok(preflightIdx > 0, "preview.yml must define the preflight step");
  assert.ok(publishPluginIdx > preflightIdx, "preview.yml must publish the plugin after preflight");
  assert.ok(pushImageIdx > publishPluginIdx, "preview.yml must push the container image after publishing the plugin");
  assert.match(yml, /Manage Actions access/u);
});

test("build-plugin.mjs records gitHead only when --git-head is passed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broam-plugin-githead-"));
  try {
    await execFileAsync(process.execPath, [
      BUILD_PLUGIN_SCRIPT,
      "--version",
      "0.1.0-preview.2",
      "--git-head",
      THIS_SHA,
      "--pack",
      "--verify",
      "--out",
      dir,
    ]);
    const tgz = join(dir, "wyrd-company-kiroshi-plugin-broam-0.1.0-preview.2.tgz");
    const { stdout } = await execFileAsync("tar", ["-xOf", tgz, "package/package.json"]);
    const manifest = JSON.parse(stdout);
    assert.equal(manifest.gitHead, THIS_SHA);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
