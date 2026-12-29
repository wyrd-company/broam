import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { suite, test } from "node:test";

import { settingsOf } from "../src/configuration/settings.ts";
import { checkUserDocs } from "./check-docs.mjs";
import { generate } from "./generate-docs.mjs";
import { hookConfiguration, ROOT, serviceConfiguration } from "./specifications.mjs";

suite("user documentation", () => {
  test("passes published link, nav, asset, and example checks", () => {
    checkUserDocs();
  });

  test("matches the schema-generated configuration reference and published schema copies", () => {
    for (const [name, expected] of Object.entries(generate())) {
      const actual = readFileSync(join(ROOT, name), "utf8");
      assert.equal(actual, expected, `${name} is out of date; run \`task generate\`.`);
    }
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
