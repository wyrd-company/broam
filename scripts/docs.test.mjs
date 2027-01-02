import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";
import { parse } from "yaml";

import { settingsOf } from "../src/configuration/settings.ts";
import { assertGateEvent, assertRequest } from "../tests/definition-v0-2.ts";
import { checkComposeExample, checkGuideVersions, checkUserDocs } from "./check-docs.mjs";
import { generate } from "./generate-docs.mjs";
import { hookConfiguration, ROOT, serviceConfiguration } from "./specifications.mjs";
import { guidesWith, releaseVersion } from "./version-in-guides.mjs";

suite("user documentation", () => {
  test("passes published link, nav, asset, and example checks", () => {
    checkUserDocs();
  });

  test("fails when a guide names another version than the release, and the release writes it before its commit", () => {
    const next = guidesWith("7.8.9");
    for (const file of ["docs/user/examples/compose.yml", "docs/user/setup.md"]) {
      const oneBehind = (name) => (name === file ? readFileSync(join(ROOT, name), "utf8") : next[name]);
      assert.throws(() => checkGuideVersions("7.8.9", oneBehind), new RegExp(`${file} names another version of Broam than 7\\.8\\.9`, "u"));
    }
    const written = (name) => next[name] ?? readFileSync(join(ROOT, name), "utf8");
    checkGuideVersions("7.8.9", written);
    assert.throws(() => checkGuideVersions("7.8.9", (name) => (name === "docs/user/held-threads.md" ? "`ghcr.io/wyrd-company/broam:0.1.0`" : written(name))), /held-threads\.md names the image/u);
    assert.throws(() => checkGuideVersions("7.8.9", (name) => (name === "docs/user/docs.yml" ? "docker pull ghcr.io/wyrd-company/broam:7.8.9" : written(name))), /docs\.yml names the image by a version/u);
    assert.throws(() => guidesWith("7.8.9", () => "nothing"), /has 0 lines/u);
    checkGuideVersions(releaseVersion());

    const { jobs } = parse(readFileSync(join(ROOT, ".github/workflows/version.yml"), "utf8"));
    assert.equal(jobs.cut.steps.find(({ id }) => id === "cut").with["after-apply"], "node scripts/version-in-guides.mjs");
  });

  test("rejects compose.yml when required service mounts or secret grants are removed", () => {
    const baseCompose = parse(readFileSync(join(ROOT, "docs/user/examples/compose.yml"), "utf8"));
    const minimalConfig = parse(readFileSync(join(ROOT, "docs/user/examples/config-minimal.yml"), "utf8"));
    checkComposeExample(baseCompose, minimalConfig);

    const noServiceSecret = structuredClone(baseCompose);
    delete noServiceSecret.services.broam.secrets;
    assert.throws(() => checkComposeExample(noServiceSecret, minimalConfig), /\/run\/secrets\/xolotl-key/u);

    const wrongSecretTarget = structuredClone(baseCompose);
    wrongSecretTarget.services.broam.secrets = [{ source: "xolotl-key", target: "/run/secrets/other-key" }];
    assert.throws(() => checkComposeExample(wrongSecretTarget, minimalConfig), /\/run\/secrets\/xolotl-key/u);

    const noTopLevelSecret = structuredClone(baseCompose);
    delete noTopLevelSecret.secrets["xolotl-key"];
    assert.throws(() => checkComposeExample(noTopLevelSecret, minimalConfig), /secrets\.xolotl-key/u);

    const noConfigMount = structuredClone(baseCompose);
    noConfigMount.services.broam.volumes = noConfigMount.services.broam.volumes.filter((v) => !String(v).includes("/etc/broam/config.yml"));
    assert.throws(() => checkComposeExample(noConfigMount, minimalConfig), /\/etc\/broam\/config\.yml/u);

    const noDataMount = structuredClone(baseCompose);
    noDataMount.services.broam.volumes = noDataMount.services.broam.volumes.filter((v) => !String(v).includes(":/data"));
    assert.throws(() => checkComposeExample(noDataMount, minimalConfig), /\/data/u);
  });

  test("matches the schema-generated configuration reference and published schema copies", () => {
    for (const [name, expected] of Object.entries(generate())) {
      const actual = readFileSync(join(ROOT, name), "utf8");
      assert.equal(actual, expected, `${name} is out of date; run \`task generate\`.`);
    }
  });

  test("shows a workflow's author a start and events that fit the definitions", () => {
    const page = readFileSync(join(ROOT, "docs/user/start-work-from-a-workflow.md"), "utf8");
    const [start, ...events] = [...page.matchAll(/^```json\n([\s\S]*?)^```/gmu)].map(([, text]) => JSON.parse(text));
    assertRequest("POST", "/v1/starts", start);
    for (const event of events) assertGateEvent(event);
    assert.deepEqual(events.map(({ type }) => type), ["broam.gate.closed", "broam.gate.removed", "broam.ready.released", "broam.reset.due"]);
  });

  test("documents every environment variable and CLI flag derived from both schemas", () => {
    const configDoc = readFileSync(join(ROOT, "docs/user/configuration.md"), "utf8");
    for (const [schema, prefix] of [[serviceConfiguration(), "BROAM"], [hookConfiguration(), "BROAM_HOOK"]]) {
      for (const setting of settingsOf(schema, prefix)) {
        assert.ok(configDoc.includes(`\`${setting.variable}\``), `configuration.md is missing ${setting.variable}`);
        if (setting.flag !== null) {
          assert.ok(configDoc.includes(`\`--${setting.flag}\``), `configuration.md is missing --${setting.flag}`);
        }
      }
    }
  });
});
