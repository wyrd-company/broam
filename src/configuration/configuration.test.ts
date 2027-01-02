import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, suite, test } from "node:test";

import { ConfigurationError, load, type Given } from "./configuration.ts";
import { HOOK } from "./hook.ts";
import { readSecret, SecretError } from "./secrets.ts";
import { loadService, SERVICE, type Configuration } from "./service.ts";
import { settingsOf } from "./settings.ts";

const folder = mkdtempSync(join(tmpdir(), "broam-configuration-"));
after(() => rmSync(folder, { recursive: true, force: true }));

const file = (text: string, name = "config.yml"): string => {
  writeFileSync(join(folder, name), text);
  return join(folder, name);
};
const given = (rest: Partial<Given> = {}): Given => ({ arguments: [], environment: {}, folder, home: "/home/ana", ...rest });
const MINIMAL = "xolotl:\n  url: https://xolotl.example.com\n  key:\n    file: xolotl-key\nkiroshi:\n  url: https://kiroshi.example.com\n";
const withFile = (text: string, rest: Partial<Given> = {}): Given => given({ ...rest, environment: { BROAM_CONFIG: file(text), ...rest.environment } });
/** What a person is told about a configuration. */
const problems = (from: Given): readonly string[] => {
  try {
    loadService(from);
  } catch (error) {
    if (error instanceof ConfigurationError) return error.problems;
    throw error;
  }
  return assert.fail("the configuration was taken");
};

suite("the configuration of the service", () => {
  test("is taken with nothing but what Broam needs, and the rest has its defaults", () => {
    const { value, originOf } = loadService(withFile(MINIMAL));
    assert.deepEqual(value, { xolotl: { url: "https://xolotl.example.com", key: { file: join(folder, "xolotl-key") } }, kiroshi: { url: "https://kiroshi.example.com" }, pools: [], "listen-address": "0.0.0.0:8420", "state-dir": "/data" });
    assert.deepEqual(originOf(["xolotl", "key"]), { name: join(folder, "config.yml"), folder });
  });

  test("takes a flag over a variable, a variable over the file, and a secret as a whole", () => {
    const { value } = loadService(withFile(MINIMAL, {
      arguments: ["--xolotl-url", "https://flag.example.com", "--state-dir=~/broam"],
      environment: { BROAM_XOLOTL_URL: "https://variable.example.com", BROAM_KIROSHI_URL: "https://variable.example.com", BROAM_XOLOTL_KEY_COMMAND: '["./helper", "key"]', UNRELATED: "x" },
    }));
    assert.equal(value.xolotl.url, "https://flag.example.com");
    assert.equal(value.kiroshi.url, "https://variable.example.com");
    assert.deepEqual(value.xolotl.key, { command: [join(folder, "helper"), "key"], timeout: "10s" });
    assert.equal(value["state-dir"], "/home/ana/broam");
  });

  test("can be given without a file", () => {
    const environment = { BROAM_XOLOTL_URL: "https://xolotl.example.com", BROAM_XOLOTL_KEY_VALUE: "xol_1", BROAM_KIROSHI_URL: "http://localhost:3000" };
    assert.deepEqual(load<Configuration>({ ...SERVICE, file: join(folder, "missing.yml") }, given({ environment })).value.xolotl.key, { value: "xol_1" });
  });

  const mistakes: Record<string, readonly [string | (() => Given), RegExp]> = {
    "a misspelled setting": [`${MINIMAL}listen-adress: 0.0.0.0:80\n`, /config\.yml: there is no setting "listen-adress" here\.$/u],
    "a missing key": ["xolotl:\n  url: https://x.example.com\nkiroshi:\n  url: https://k.example.com\n", /config\.yml, xolotl\.key: is missing\. A client key whose policy has the `budget` scope/u],
    "a secret with two sources": [MINIMAL.replace("    file: xolotl-key", "    file: xolotl-key\n    value: x"), /xolotl\.key: is not as it has to be\. Where a secret is read from\. Name exactly one source\.$/u],
    "an address without https": [MINIMAL.replace("https://kiroshi", "kiroshi"), /kiroshi\.url: is not as it has to be\. The address of the Kiroshi Controller.* For example https:\/\/kiroshi\.example\.com$/u],
    "a provider that Broam does not know": [`${MINIMAL}pools:\n  - {provider: grok, window: 7d, models: ["*"]}\n`, /pools\.0\.provider: has to be claude, codex, antigravity\./u],
    "text that is not YAML": ["xolotl: [", /config\.yml is not YAML that Broam can read/u],
    "a named file that is not there": [() => given({ arguments: ["--config", "none.yml"] }), /none\.yml cannot be read \(ENOENT\)\.$/u],
    "a flag that is none": [() => given({ arguments: ["--xolotl-key-value", "x"] }), /Unknown option '--xolotl-key-value'/u],
    "a part of a secret in a variable": [() => withFile(MINIMAL, { environment: { BROAM_XOLOTL_KEY_TIMEOUT: "5s" } }), /^BROAM_XOLOTL_KEY_TIMEOUT, xolotl\.key: is not as it has to be/u],
    "a list that is no list": [() => withFile(MINIMAL, { environment: { BROAM_XOLOTL_KEY_COMMAND: "helper key" } }), /^BROAM_XOLOTL_KEY_COMMAND: has to be a JSON array/u],
  };
  const KEY = `ed25519/${"0".repeat(64)}`;
  const OIDC = "oidc:\n  issuer: https://idp.example.com\n  client-id: broam\n  client-secret: {file: oidc}\n  public-url: https://broam.example.com\n";
  Object.assign(mistakes, {
    "a sign-in that anybody passes": [`${MINIMAL}${OIDC}`, /oidc\.access: is missing\. Who may use Broam's web interface/u],
    "two rules for who may sign in": [`${MINIMAL}${OIDC}  access: {allowed-subjects: [ana], provider-restricted: true}\n`, /oidc\.access: is not as it has to be\. Who may use Broam's web interface/u],
    "a list of nobody": [`${MINIMAL}${OIDC}  access: {allowed-subjects: []}\n`, /oidc\.access: is not as it has to be/u],
    "a web interface over plain HTTP": [`${MINIMAL}${OIDC.replace("https://broam", "http://broam")}  access: {provider-restricted: true}\n`, /oidc\.public-url: is not as it has to be/u],
    "Kynes without the key of an operator": [`${MINIMAL}kynes:\n  service-url: https://kynes.example.com\n`, /kynes\.pinned-keys: is missing\. The operators who may/u],
    "Kynes without its address": [`${MINIMAL}kynes:\n  pinned-keys: {alice: ${KEY}}\n`, /config\.yml, kynes: is not as it has to be\. .*`service-url` has to be there unless `revocation` is `skip`\.$/u],
    "a key that is none": [`${MINIMAL}kynes:\n  service-url: https://kynes.example.com\n  pinned-keys: {alice: ed25519/abc}\n`, /kynes\.pinned-keys\.alice: is not as it has to be/u],
    "a check that may take too long": [() => withFile(`${MINIMAL}kynes:\n  service-url: https://kynes.example.com\n  pinned-keys: {alice: ${KEY}}\n`, { environment: { BROAM_KYNES_TIMEOUT: "30s" } }), /^BROAM_KYNES_TIMEOUT, kynes\.timeout: is not as it has to be/u],
  } satisfies typeof mistakes);
  for (const [name, [from, expected]] of Object.entries(mistakes)) {
    test(`names ${name} and where it is`, () => {
      const [first, ...others] = problems(typeof from === "string" ? withFile(from) : from());
      assert.match(first!, expected);
      assert.deepEqual(others, []);
    });
  }

  test("takes the sign-in of the web interface from its file and from variables", () => {
    const { oidc } = loadService(withFile(`${MINIMAL}${OIDC}  access: {allowed-subjects: [ana]}\n`)).value;
    assert.deepEqual(oidc, { issuer: "https://idp.example.com", "client-id": "broam", "client-secret": { file: join(folder, "oidc") }, "public-url": "https://broam.example.com", "session-ttl": "24h", access: { "allowed-subjects": ["ana"] } });
    const from = (environment: Record<string, string>) => loadService(withFile(`${MINIMAL}${OIDC}  access: {allowed-subjects: [ana]}\n`, { environment })).value.oidc!.access;
    assert.deepEqual(from({ BROAM_OIDC_ACCESS_ALLOWED_SUBJECTS: '["ben"]' }), { "allowed-subjects": ["ben"] });
    assert.deepEqual(from({ BROAM_OIDC_ACCESS_PROVIDER_RESTRICTED: "true" }), { "provider-restricted": true });
    assert.deepEqual(from({ BROAM_OIDC_ACCESS_REQUIRED_CLAIM_NAME: "groups", BROAM_OIDC_ACCESS_REQUIRED_CLAIM_VALUE: "broam" }), { "required-claim": { name: "groups", value: "broam" } });
  });

  test("takes the keys of Kynes's operators from the file alone, and its other settings from anywhere", () => {
    const keys = `${MINIMAL}kynes:\n  pinned-keys: {alice: ${KEY}, bob-2: ${KEY}}\n`;
    const { kynes } = loadService(withFile(keys, { environment: { BROAM_KYNES_SERVICE_URL: "https://kynes.example.com", BROAM_KYNES_TIMEOUT: "10s" } })).value;
    assert.deepEqual(kynes, { "pinned-keys": { alice: KEY, "bob-2": KEY }, "service-url": "https://kynes.example.com", revocation: "required", timeout: "10s" });
    assert.equal(loadService(withFile(keys, { environment: { BROAM_KYNES_REVOCATION: "skip" } })).value.kynes!["service-url"], undefined);
    assert.ok(!settingsOf(SERVICE.schema, SERVICE.prefix).some(({ path }) => path.includes("pinned-keys")));
    assert.equal(problems(withFile(keys.replace("bob-2", "Bob"))).length > 0, true);
    assert.equal(problems(withFile(`${MINIMAL}kynes:\n  revocation: skip\n  pinned-keys: {}\n`)).length > 0, true);
  });

  test("names everything that is wrong at once", () => {
    assert.equal(problems(withFile("xolotl: {}\n")).length, 3);
  });

  test("keeps a sign-in to OpenBao for the server that it was set for", () => {
    const vault = `${MINIMAL}vault:\n  address: https://bao.example.com\n  auth:\n    mode: token\n    token: {value: abc}\n`;
    assert.equal(loadService(withFile(vault)).value.vault!.auth!.mode, "token");
    assert.equal(loadService(withFile(vault, { environment: { BAO_ADDR: "https://other.example.com" } })).value.vault!.auth, undefined);
    const both = loadService(withFile(vault, { environment: { VAULT_ADDR: "unix://bao.sock", VAULT_TOKEN: "second", BAO_TOKEN: "first" } })).value.vault!;
    assert.deepEqual(both, { address: `unix://${join(folder, "bao.sock")}`, auth: { mode: "token", token: { value: "first" } } });
  });

  test("has a variable for every setting and no flag for a secret itself", () => {
    const settings = settingsOf(SERVICE.schema, SERVICE.prefix);
    assert.ok(settings.some(({ variable, flag }) => variable === "BROAM_NATS_CREDENTIALS_VAULT_PATH" && flag === "nats-credentials-vault-path"));
    assert.ok(settings.filter(({ variable }) => variable.endsWith("_VALUE")).every(({ flag }) => flag === null));
    assert.ok(!settings.some(({ path }) => path[0] === "pools"));
  });
});

suite("the configuration of the hook", () => {
  test("is what the user's file says over the one for the whole machine", () => {
    const machine = file("broam-url: https://broam.example.com\nca-file: ca.pem\ntoken: {file: shared}\n", "machine.yml");
    mkdirSync(join(folder, "home/.config/broam"), { recursive: true });
    mkdirSync(join(folder, "xdg/broam"), { recursive: true });
    file("token: {file: ~/token}\n", "home/.config/broam/hook.yml");
    file("token: {value: brm_1}\n", "xdg/broam/hook.yml");
    const read = (environment: Record<string, string> = {}) => load(({ ...HOOK, file: machine }), given({ home: join(folder, "home"), environment }));
    assert.deepEqual(read().value, { "broam-url": "https://broam.example.com", "ca-file": join(folder, "ca.pem"), token: { file: join(folder, "home/token") } });
    assert.equal(read().originOf(["token"]).name, join(folder, "home/.config/broam/hook.yml"));
    assert.deepEqual((read({ XDG_CONFIG_HOME: join(folder, "xdg") }).value as { token: unknown }).token, { value: "brm_1" });
    assert.deepEqual((read({ XDG_CONFIG_HOME: "relative" }).value as { token: unknown }).token, { file: join(folder, "home/token") });
    // A file that is named takes the place of both.
    assert.throws(() => read({ BROAM_HOOK_CONFIG: file("token: {value: brm_2}\n", "named.yml") }), (error: unknown) => error instanceof ConfigurationError && /named\.yml, broam-url: is missing/u.test(error.problems[0]!));
  });
  test("never echoes secret values in parse or validation errors for service config.yml or hook.yml", () => {
    const SECRET = "SECRET_MARKER_DO_NOT_LEAK_7741";
    const serviceSamples = [
      `xolotl:\n  url: https://xolotl.example.com\n  key:\n    value: "${SECRET}\nkiroshi:\n  url: https://kiroshi.example.com\n`,
      `xolotl:\n  url: https://xolotl.example.com\n  key:\n\tvalue: ${SECRET}\nkiroshi:\n  url: https://kiroshi.example.com\n`,
      `xolotl:\n  url: https://xolotl.example.com\n  key:\n    value: ${SECRET}: bad\nkiroshi:\n  url: https://kiroshi.example.com\n`,
      `xolotl:\n  url: https://xolotl.example.com\n  key: [${SECRET}\n`,
      `xolotl:\n  url: https://xolotl.example.com\n  key: ${SECRET}\nkiroshi:\n  url: https://kiroshi.example.com\n`,
      `xolotl:\n  url: https://xolotl.example.com\n  key:\n    value: ${SECRET}\n    file: xolotl-key\nkiroshi:\n  url: https://kiroshi.example.com\n`,
      `xolotl:\n  url: https://xolotl.example.com\n  key:\n    file: xolotl-key\nkiroshi:\n  url: https://kiroshi.example.com\nnats:\n  url: nats://nats.example.com:4222\n  credentials:\n    value: "${SECRET}\n`,
      `xolotl:\n  url: https://xolotl.example.com\n  key:\n    file: xolotl-key\nkiroshi:\n  url: https://kiroshi.example.com\nvault:\n  address: https://bao.example.com\n  auth:\n    mode: token\n    token:\n      value: "${SECRET}\n`,
      `- ${SECRET}\n`,
    ];
    for (const sample of serviceSamples) {
      const errs = problems(withFile(sample));
      const combined = errs.join("\n");
      assert.ok(!combined.includes(SECRET), `service config error leaked secret: ${combined}`);
      assert.match(combined, /config\.yml/u);
    }

    const hookSamples = [
      `broam-url: https://broam.example.com\ntoken:\n  value: "${SECRET}\n`,
      `broam-url: https://broam.example.com\ntoken:\n\tvalue: ${SECRET}\n`,
      `broam-url: https://broam.example.com\ntoken:\n  value: ${SECRET}: broken\n`,
      `broam-url: https://broam.example.com\ntoken: [${SECRET}\n`,
      `broam-url: https://broam.example.com\ntoken: ${SECRET}\n`,
      `broam-url: https://broam.example.com\ntoken:\n  value: ${SECRET}\n  file: /tmp/t\n`,
      `broam-url: https://broam.example.com\ntoken:\n  vault:\n    path: p\n    key: k\nvault:\n  address: https://bao.example.com\n  auth:\n    mode: approle\n    role-id: broam\n    secret-id:\n      value: "${SECRET}\n`,
      `- ${SECRET}\n`,
    ];
    for (const sample of hookSamples) {
      const path = file(sample, "bad-hook.yml");
      let caught: unknown;
      try {
        load(HOOK, given({ environment: { BROAM_HOOK_CONFIG: path } }));
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof ConfigurationError, "expected ConfigurationError for bad hook.yml");
      const combined = caught.problems.join("\n");
      assert.ok(!combined.includes(SECRET), `hook config error leaked secret: ${combined}`);
      assert.match(combined, /bad-hook\.yml/u);
    }
  });
});

suite("a secret", () => {
  const vaults: { close: () => void }[] = [];
  after(() => vaults.forEach((server) => server.close()));
  const served = async (answer: RequestListener, listen: string | number): Promise<string> => {
    const server = createServer(answer);
    vaults.push(server);
    server.listen(...((typeof listen === "string" ? [listen] : [listen, "127.0.0.1"]) as [number, string]));
    await once(server, "listening");
    const address = server.address();
    return typeof address === "string" ? `unix://${address}` : `http://127.0.0.1:${address!.port}`;
  };
  const refusal = (kind: SecretError["kind"], message: RegExp) => (error: unknown): boolean => error instanceof SecretError && error.kind === kind && message.test(error.message);

  test("is read from a file without the end of its line", async () => {
    assert.equal(await readSecret({ file: file("xol_1\n", "key") }, undefined, folder), "xol_1");
    await assert.rejects(readSecret({ file: file("\n", "empty") }, undefined, folder), refusal("missing", /\/empty is empty\.$/u));
    await assert.rejects(readSecret({ file: join(folder, "none") }, undefined, folder), refusal("missing", /\/none is not there\.$/u));
  });

  test("is read from a command, which runs where the setting was written", async () => {
    file("from-here", "beside");
    assert.equal(await readSecret({ command: ["cat", "beside"] }, undefined, folder), "from-here");
    await assert.rejects(readSecret({ command: ["false"] }, undefined, folder), refusal("missing", /^false failed \(1\)\.$/u));
    await assert.rejects(readSecret({ command: ["sleep", "5"], timeout: "50ms" }, undefined, folder), refusal("missing", /took longer than 50ms/u));
  });

  test("is read from OpenBao over a socket, with an AppRole over HTTP, and says what is wrong", async () => {
    const asked: string[] = [];
    const bao: RequestListener = (request, response) => {
      asked.push(`${request.method} ${request.url} ${request.headers["x-vault-token"] ?? "-"}`);
      if (request.url === "/v1/auth/approle/login") return void response.end(JSON.stringify({ auth: { client_token: "from-approle" } }));
      if (request.url !== "/v1/kv/data/broam/xolotl") return void response.writeHead(404).end("{}");
      response.end(JSON.stringify({ data: { data: { api_key: "xol_2" } } }));
    };
    const place = { mount: "kv", path: "broam/xolotl", key: "api_key" };
    const socket = await served(bao, join(folder, "bao.sock"));
    assert.equal(await readSecret({ vault: place }, { address: socket }, folder), "xol_2");
    const address = await served(bao, 0);
    assert.equal(await readSecret({ vault: place }, { address, auth: { mode: "approle", "role-id": "broam", "secret-id": { value: "s" } } }, folder), "xol_2");
    assert.deepEqual(asked, ["GET /v1/kv/data/broam/xolotl -", "POST /v1/auth/approle/login -", "GET /v1/kv/data/broam/xolotl from-approle"]);
    await assert.rejects(readSecret({ vault: { ...place, path: "none" } }, { address }, folder), refusal("missing", /nothing at kv\/none/u));
    await assert.rejects(readSecret({ vault: { ...place, key: "other" } }, { address }, folder), refusal("missing", /no text under the key other/u));
    await assert.rejects(readSecret({ vault: place }, { address: "http://127.0.0.1:9" }, folder), refusal("silent", /does not answer/u));
  });
});
