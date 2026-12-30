#!/usr/bin/env node
// Preflight checks for .github/workflows/preview.yml before pushing either the
// container image to GHCR or @wyrd-company/kiroshi-plugin-broam to GitHub Packages.
// Writes nothing to either registry: checks existing versions against the target
// commit/tarball, refuses to overwrite versions from another commit (suggesting
// the next free preview number), and verifies plugin write access before any push.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const PREVIEW_VERSION_RE = /^(\d+\.\d+\.\d+)-preview\.([1-9]\d*)$/u;
const GIT_SHA_RE = /^[0-9a-f]{40}$/u;
const SCOPED_PACKAGE_RE = /^@([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/u;
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const OCI_MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export function parsePreviewVersion(version) {
  const match = PREVIEW_VERSION_RE.exec(version);
  if (!match) {
    throw new Error(`Invalid preview version '${version}': expected X.Y.Z-preview.N with positive integer N.`);
  }
  return {
    version,
    base: match[1],
    previewNumber: Number(match[2]),
  };
}

export function parseScopedPackage(packageName) {
  const match = SCOPED_PACKAGE_RE.exec(packageName);
  if (!match) {
    throw new Error(`Invalid scoped package name '${packageName}': expected @owner/name.`);
  }
  return { owner: match[1], name: match[2], fullName: packageName };
}

export function computeTarballDigests(tarballPath) {
  const bytes = readFileSync(tarballPath);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const shasum = createHash("sha1").update(bytes).digest("hex");
  return { integrity, shasum };
}

export function computeNextFreePreviewNumber(base, currentPreviewNumber, existingNames) {
  const prefix = `${base}-preview.`;
  let highest = currentPreviewNumber;
  for (const name of existingNames) {
    if (typeof name !== "string" || !name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (!/^[1-9]\d*$/u.test(suffix)) continue;
    const n = Number(suffix);
    if (n > highest) highest = n;
  }
  return highest + 1;
}

export function formatPackagePermissionMessage({ repository, packageName, settingsUrl, detail }) {
  return [
    `Repository ${repository} cannot write ${packageName} on GitHub Packages (${detail}).`,
    `Open the package's settings page (${settingsUrl}), go to "Manage Actions access", and grant ${repository} Write access.`,
  ].join(" ");
}

function parseWwwAuthenticateBearer(header) {
  if (!header || !/^Bearer\s+/iu.test(header)) return null;
  const params = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/gu;
  let match;
  while ((match = re.exec(header)) !== null) {
    params[match[1].toLowerCase()] = match[2];
  }
  return params.realm ? params : null;
}

function parseNextLink(linkHeader, currentUrl) {
  if (!linkHeader) return null;
  const match = /<([^>]+)>;\s*rel="next"/iu.exec(linkHeader);
  if (!match) return null;
  return new URL(match[1], currentUrl).toString();
}

async function fetchWithTimeout(url, options, timeoutMs, label) {
  try {
    return await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${label} did not answer (${url}): ${reason}`);
  }
}

async function readJsonResponse(res, label, url) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON (${res.status}) for ${url}.`);
  }
}

async function exchangeOciBearerToken({ challenge, scopeOverride, actor, token, timeoutMs }) {
  const tokenUrl = new URL(challenge.realm);
  if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
  const scope = scopeOverride ?? challenge.scope;
  if (scope) tokenUrl.searchParams.set("scope", scope);
  const headers = { Accept: "application/json" };
  if (token) {
    const user = actor || "x-access-token";
    headers.Authorization = `Basic ${Buffer.from(`${user}:${token}`, "utf8").toString("base64")}`;
  }
  const res = await fetchWithTimeout(tokenUrl.toString(), { method: "GET", headers }, timeoutMs, "GHCR token endpoint");
  if (res.status === 401 || res.status === 403) {
    const body = (await res.text()).trim();
    throw new Error(`GHCR denied ${scope || "registry"} access (HTTP ${res.status}${body ? `: ${body}` : ""}).`);
  }
  if (!res.ok) {
    throw new Error(`GHCR token endpoint answered HTTP ${res.status} for ${tokenUrl.toString()}.`);
  }
  const data = await readJsonResponse(res, "GHCR token endpoint", tokenUrl.toString());
  const bearer = data.token || data.access_token;
  if (typeof bearer !== "string" || bearer.length === 0) {
    throw new Error("GHCR token endpoint returned no bearer token.");
  }
  return bearer;
}

function createGhcrClient({ ghcrUrl, actor, token, timeoutMs }) {
  const baseUrl = ghcrUrl.replace(/\/+$/u, "");
  let cachedPullToken = null;
  let lastChallenge = null;

  async function request(pathOrUrl, { accept, tokenOverride } = {}) {
    const url = /^https?:\/\//u.test(pathOrUrl) ? pathOrUrl : `${baseUrl}${pathOrUrl}`;
    const headers = {};
    if (accept) headers.Accept = accept;
    const authToken = tokenOverride ?? cachedPullToken;
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    let res = await fetchWithTimeout(url, { method: "GET", headers }, timeoutMs, "GHCR");
    if (res.status === 401 && !tokenOverride) {
      const challenge = parseWwwAuthenticateBearer(res.headers.get("www-authenticate"));
      if (challenge) {
        lastChallenge = challenge;
        cachedPullToken = await exchangeOciBearerToken({ challenge, actor, token, timeoutMs });
        headers.Authorization = `Bearer ${cachedPullToken}`;
        res = await fetchWithTimeout(url, { method: "GET", headers }, timeoutMs, "GHCR");
      }
    }
    return { res, url };
  }

  async function verifyPushScope(image) {
    const scope = `repository:${image}:pull,push`;
    if (lastChallenge) {
      await exchangeOciBearerToken({ challenge: lastChallenge, scopeOverride: scope, actor, token, timeoutMs });
      return;
    }
    const { res, url } = await request("/v2/", { accept: "application/json", tokenOverride: "" });
    if (res.status === 200) return;
    if (res.status === 401) {
      const challenge = parseWwwAuthenticateBearer(res.headers.get("www-authenticate"));
      if (challenge) {
        lastChallenge = challenge;
        await exchangeOciBearerToken({ challenge, scopeOverride: scope, actor, token, timeoutMs });
        return;
      }
      throw new Error(`GHCR denied access to ${url} (HTTP 401).`);
    }
    if (res.status === 403) {
      throw new Error(`GHCR denied push access to ${image} (HTTP 403).`);
    }
    throw new Error(`GHCR answered HTTP ${res.status} for ${url}.`);
  }

  async function listTags(image) {
    const tags = [];
    let nextPath = `/v2/${image}/tags/list`;
    const visited = new Set();
    while (nextPath && !visited.has(nextPath)) {
      visited.add(nextPath);
      const { res, url } = await request(nextPath, { accept: "application/json" });
      if (res.status === 404) return tags;
      if (!res.ok) {
        throw new Error(`GHCR tags list answered HTTP ${res.status} for ${url}.`);
      }
      const data = await readJsonResponse(res, "GHCR tags list", url);
      if (Array.isArray(data.tags)) {
        for (const tag of data.tags) {
          if (typeof tag === "string") tags.push(tag);
        }
      }
      nextPath = parseNextLink(res.headers.get("link"), url);
    }
    return tags;
  }

  async function inspectImageVersion(image, version) {
    const { res, url } = await request(`/v2/${image}/manifests/${encodeURIComponent(version)}`, {
      accept: OCI_MANIFEST_ACCEPT,
    });
    if (res.status === 404) {
      const body = await res.text();
      if (body.length === 0 || /MANIFEST_UNKNOWN|NAME_UNKNOWN|manifest unknown|not found/iu.test(body)) {
        return { state: "absent", revisions: [] };
      }
      throw new Error(`GHCR returned unexpected 404 body for ${image}:${version}: ${body.slice(0, 200)}`);
    }
    if (!res.ok) {
      const body = (await res.text()).trim();
      throw new Error(`GHCR manifest lookup failed for ${image}:${version} (HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}).`);
    }

    const manifest = await readJsonResponse(res, "GHCR manifest lookup", url);
    const configDigests = [];

    if (Array.isArray(manifest.manifests)) {
      const runnable = manifest.manifests.filter((entry) => {
        if (!entry || typeof entry.digest !== "string") return false;
        if (entry.annotations?.["vnd.docker.reference.type"] === "attestation-manifest") return false;
        if (entry.platform?.architecture === "unknown" && entry.platform?.os === "unknown") return false;
        return true;
      });
      if (runnable.length === 0) {
        throw new Error(`GHCR image index for ${image}:${version} contains no runnable platform manifests.`);
      }
      for (const entry of runnable) {
        const subAccept = typeof entry.mediaType === "string" ? entry.mediaType : OCI_MANIFEST_ACCEPT;
        const subResp = await request(`/v2/${image}/manifests/${entry.digest}`, { accept: subAccept });
        if (!subResp.res.ok) {
          throw new Error(`GHCR platform manifest lookup failed for ${image}@${entry.digest} (HTTP ${subResp.res.status}).`);
        }
        const subManifest = await readJsonResponse(subResp.res, "GHCR platform manifest", subResp.url);
        if (typeof subManifest.config?.digest !== "string") {
          throw new Error(`GHCR platform manifest ${entry.digest} for ${image}:${version} has no config digest.`);
        }
        configDigests.push(subManifest.config.digest);
      }
    } else if (typeof manifest.config?.digest === "string") {
      configDigests.push(manifest.config.digest);
    } else {
      throw new Error(`GHCR manifest for ${image}:${version} has neither manifests list nor config digest.`);
    }

    const revisions = [];
    for (const digest of configDigests) {
      const cfgResp = await request(`/v2/${image}/blobs/${digest}`, { accept: "application/json" });
      if (!cfgResp.res.ok) {
        throw new Error(`GHCR config blob lookup failed for ${image}@${digest} (HTTP ${cfgResp.res.status}).`);
      }
      const cfg = await readJsonResponse(cfgResp.res, "GHCR config blob", cfgResp.url);
      const rev = cfg?.config?.Labels?.["org.opencontainers.image.revision"];
      revisions.push(typeof rev === "string" && rev.length > 0 ? rev : null);
    }
    return { state: "present", revisions };
  }

  return { inspectImageVersion, listTags, verifyPushScope };
}

function matchesPluginEntry(entry, { revision, integrity, shasum }) {
  const entryGitHead = typeof entry?.gitHead === "string" && entry.gitHead.length > 0 ? entry.gitHead : null;
  if (entryGitHead !== null) {
    return {
      matches: entryGitHead === revision,
      described: `commit ${entryGitHead}`,
    };
  }
  const listedIntegrity = typeof entry?.dist?.integrity === "string" ? entry.dist.integrity : "";
  const integrityTokens = listedIntegrity.split(/\s+/u).filter(Boolean);
  if (integrityTokens.includes(integrity)) {
    return { matches: true, described: `integrity ${integrity}` };
  }
  const listedShasum = typeof entry?.dist?.shasum === "string" ? entry.dist.shasum : "";
  if (listedShasum.length > 0 && listedShasum === shasum) {
    return { matches: true, described: `shasum ${shasum}` };
  }
  return {
    matches: false,
    described: listedIntegrity ? `integrity ${listedIntegrity}` : listedShasum ? `shasum ${listedShasum}` : "unknown commit/digest",
  };
}

function encodeScopedPackagePath(pkg) {
  return `@${encodeURIComponent(pkg.owner)}%2f${encodeURIComponent(pkg.name)}`;
}

async function inspectPluginPackage({ npmUrl, pkg, version, revision, integrity, shasum, token, repository, settingsUrl, timeoutMs }) {
  const baseUrl = npmUrl.replace(/\/+$/u, "");
  const url = `${baseUrl}/${encodeScopedPackagePath(pkg)}`;
  const res = await fetchWithTimeout(
    url,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    },
    timeoutMs,
    "GitHub Packages npm registry",
  );

  if (res.status === 401 || res.status === 403) {
    throw new Error(
      formatPackagePermissionMessage({
        repository,
        packageName: pkg.fullName,
        settingsUrl,
        detail: `HTTP ${res.status} reading package metadata`,
      }),
    );
  }
  if (res.status === 404) {
    return {
      packageExists: false,
      state: "absent",
      existingVersions: [],
      described: null,
    };
  }
  if (!res.ok) {
    const body = (await res.text()).trim();
    throw new Error(
      `GitHub Packages npm registry answered HTTP ${res.status} reading ${pkg.fullName}${body ? `: ${body.slice(0, 200)}` : ""}.`,
    );
  }

  const doc = await readJsonResponse(res, "GitHub Packages npm registry", url);
  const versions = doc && typeof doc.versions === "object" && doc.versions !== null ? doc.versions : {};
  const existingVersions = Object.keys(versions);
  const entry = Object.prototype.hasOwnProperty.call(versions, version) ? versions[version] : null;
  if (!entry) {
    return {
      packageExists: true,
      state: "absent",
      existingVersions,
      described: null,
    };
  }
  const match = matchesPluginEntry(entry, { revision, integrity, shasum });
  return {
    packageExists: true,
    state: match.matches ? "same-commit" : "conflict",
    existingVersions,
    described: match.described,
  };
}

async function verifyPluginWriteAccess({
  npmUrl,
  githubApiUrl,
  pkg,
  packageExists,
  repository,
  token,
  timeoutMs,
}) {
  let settingsUrl = `https://github.com/orgs/${pkg.owner}/packages/npm/package/${pkg.name}/settings`;

  if (githubApiUrl) {
    const apiBase = githubApiUrl.replace(/\/+$/u, "");
    const metaUrl = `${apiBase}/orgs/${encodeURIComponent(pkg.owner)}/packages/npm/${encodeURIComponent(pkg.name)}`;
    const metaRes = await fetchWithTimeout(
      metaUrl,
      {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
      timeoutMs,
      "GitHub Packages API",
    );

    if (metaRes.status === 401 || metaRes.status === 403) {
      throw new Error(
        formatPackagePermissionMessage({
          repository,
          packageName: pkg.fullName,
          settingsUrl,
          detail: `GitHub Packages API returned HTTP ${metaRes.status}`,
        }),
      );
    }
    if (metaRes.status === 404) {
      if (packageExists) {
        throw new Error(
          formatPackagePermissionMessage({
            repository,
            packageName: pkg.fullName,
            settingsUrl,
            detail: "GitHub Packages API returned HTTP 404 for an existing package",
          }),
        );
      }
    } else if (metaRes.ok) {
      const meta = await readJsonResponse(metaRes, "GitHub Packages API", metaUrl);
      if (typeof meta?.html_url === "string" && meta.html_url.length > 0) {
        settingsUrl = `${meta.html_url.replace(/\/+$/u, "")}/settings`;
      }
    } else {
      const body = (await metaRes.text()).trim();
      throw new Error(
        `GitHub Packages API answered HTTP ${metaRes.status} for ${metaUrl}${body ? `: ${body.slice(0, 200)}` : ""}.`,
      );
    }
  }

  // Non-writing write-authorization probe: sends an empty versions/attachments
  // document so the registry cannot create a package or publish a version, while
  // still enforcing write_package authorization (401/403 when denied vs 400/422
  // payload rejection when write access is granted).
  const npmBase = npmUrl.replace(/\/+$/u, "");
  const probeUrl = `${npmBase}/${encodeScopedPackagePath(pkg)}`;
  const probeBody = JSON.stringify({
    _id: pkg.fullName,
    name: pkg.fullName,
    repository: {
      type: "git",
      url: `https://github.com/${repository}.git`,
    },
    versions: {},
    _attachments: {},
  });
  const probeRes = await fetchWithTimeout(
    probeUrl,
    {
      method: "PUT",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: probeBody,
    },
    timeoutMs,
    "GitHub Packages npm write-access check",
  );

  if (probeRes.status === 401 || probeRes.status === 403) {
    const body = (await probeRes.text()).trim();
    throw new Error(
      formatPackagePermissionMessage({
        repository,
        packageName: pkg.fullName,
        settingsUrl,
        detail: `HTTP ${probeRes.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
      }),
    );
  }
  if (probeRes.status === 400 || probeRes.status === 422) {
    return { settingsUrl };
  }
  const body = (await probeRes.text()).trim();
  throw new Error(
    `GitHub Packages npm write-access check answered unexpected HTTP ${probeRes.status} for ${probeUrl}${body ? `: ${body.slice(0, 200)}` : ""}.`,
  );
}

export async function runPreflight({
  version,
  revision,
  repository,
  image,
  packageName,
  tarballPath,
  ghcrUrl = "https://ghcr.io",
  npmUrl = "https://npm.pkg.github.com",
  githubApiUrl = "https://api.github.com",
  actor = "",
  token,
  timeoutMs = 15_000,
}) {
  const parsedVersion = parsePreviewVersion(version);
  if (!GIT_SHA_RE.test(revision)) {
    throw new Error(`Invalid commit revision '${revision}': expected 40-character lowercase hex SHA.`);
  }
  if (!REPOSITORY_RE.test(repository)) {
    throw new Error(`Invalid repository '${repository}': expected owner/repo.`);
  }
  if (!token) {
    throw new Error("GH_TOKEN is required to run preview preflight checks.");
  }

  const pkg = parseScopedPackage(packageName);
  const defaultSettingsUrl = `https://github.com/orgs/${pkg.owner}/packages/npm/package/${pkg.name}/settings`;
  const { integrity, shasum } = computeTarballDigests(tarballPath);

  const ghcr = createGhcrClient({ ghcrUrl, actor, token, timeoutMs });
  const imageCheck = await ghcr.inspectImageVersion(image, version);

  let imageState;
  let imageDescription = null;
  if (imageCheck.state === "absent") {
    imageState = "absent";
  } else {
    const allMatch = imageCheck.revisions.length > 0 && imageCheck.revisions.every((rev) => rev === revision);
    if (allMatch) {
      imageState = "same-commit";
      imageDescription = `commit ${revision}`;
    } else {
      imageState = "conflict";
      const found = [...new Set(imageCheck.revisions.map((r) => r ?? "missing org.opencontainers.image.revision label"))];
      imageDescription = found.join(", ");
    }
  }

  const pluginCheck = await inspectPluginPackage({
    npmUrl,
    pkg,
    version,
    revision,
    integrity,
    shasum,
    token,
    repository,
    settingsUrl: defaultSettingsUrl,
    timeoutMs,
  });

  if (imageState === "conflict" || pluginCheck.state === "conflict") {
    const reasons = [];
    if (imageState === "conflict") {
      reasons.push(`GHCR image ${image}:${version} already exists from another build (${imageDescription}, expected ${revision}).`);
    }
    if (pluginCheck.state === "conflict") {
      reasons.push(`GitHub Packages ${packageName}@${version} already exists from another build (${pluginCheck.described}, expected ${revision}).`);
    }
    let nextFreeText;
    try {
      const ghcrTags = await ghcr.listTags(image);
      const nextFree = computeNextFreePreviewNumber(parsedVersion.base, parsedVersion.previewNumber, [
        ...ghcrTags,
        ...pluginCheck.existingVersions,
      ]);
      nextFreeText = `Next free preview number: ${nextFree} (${parsedVersion.base}-preview.${nextFree}).`;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      nextFreeText = `Could not list GHCR tags to compute the next free preview number (${detail}).`;
    }
    throw new Error(`${reasons.join(" ")} Existing preview versions are never overwritten. ${nextFreeText}`);
  }

  const pushImage = imageState === "absent";
  const pushPlugin = pluginCheck.state === "absent";

  if (pushImage) {
    await ghcr.verifyPushScope(image);
  }

  let settingsUrl = defaultSettingsUrl;
  if (pushPlugin) {
    const verified = await verifyPluginWriteAccess({
      npmUrl,
      githubApiUrl,
      pkg,
      packageExists: pluginCheck.packageExists,
      repository,
      token,
      timeoutMs,
    });
    settingsUrl = verified.settingsUrl;
  }

  return {
    version,
    revision,
    imageState,
    pluginState: pluginCheck.state,
    pushImage,
    pushPlugin,
    settingsUrl,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      revision: { type: "string" },
      repository: { type: "string", default: process.env.GITHUB_REPOSITORY ?? "wyrd-company/broam" },
      image: { type: "string", default: "wyrd-company/broam" },
      package: { type: "string", default: "@wyrd-company/kiroshi-plugin-broam" },
      tarball: { type: "string" },
      "ghcr-url": { type: "string", default: "https://ghcr.io" },
      "npm-url": { type: "string", default: "https://npm.pkg.github.com" },
      "github-api-url": { type: "string", default: "https://api.github.com" },
      "timeout-ms": { type: "string", default: "15000" },
      "github-output": { type: "string" },
    },
    strict: true,
  });

  if (!values.version || !values.revision || !values.tarball) {
    console.error("Usage: preview-preflight.mjs --version <X.Y.Z-preview.N> --revision <sha> --tarball <path>");
    process.exit(1);
  }

  const timeoutMs = Number(values["timeout-ms"]);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    console.error(`Invalid --timeout-ms value: ${values["timeout-ms"]}`);
    process.exit(1);
  }

  const result = await runPreflight({
    version: values.version,
    revision: values.revision,
    repository: values.repository,
    image: values.image,
    packageName: values.package,
    tarballPath: values.tarball,
    ghcrUrl: values["ghcr-url"],
    npmUrl: values["npm-url"],
    githubApiUrl: values["github-api-url"],
    actor: process.env.GITHUB_ACTOR ?? "",
    token: process.env.GH_TOKEN ?? "",
    timeoutMs,
  });

  if (values["github-output"]) {
    appendFileSync(
      values["github-output"],
      `push-image=${result.pushImage}\npush-plugin=${result.pushPlugin}\nsettings-url=${result.settingsUrl}\n`,
    );
  }

  console.log(
    JSON.stringify({
      version: result.version,
      revision: result.revision,
      image: result.imageState,
      plugin: result.pluginState,
      pushImage: result.pushImage,
      pushPlugin: result.pushPlugin,
      settingsUrl: result.settingsUrl,
    }),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::error::${message}`);
    process.exit(1);
  });
}
