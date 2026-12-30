import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { launchBrowser } from "./cdp.mjs";

test("a Chromium that does not start in time is named, and does not stay", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "broam-cdp-"));
  const { CHROME_BIN } = process.env;
  t.after(() => {
    if (CHROME_BIN === undefined) delete process.env.CHROME_BIN;
    else process.env.CHROME_BIN = CHROME_BIN;
    rmSync(folder, { recursive: true });
  });
  process.env.CHROME_BIN = join(folder, "chrome");
  writeFileSync(process.env.CHROME_BIN, `#!/bin/sh\necho $$ > "${folder}/pid"\necho still starting >&2\nexec sleep 60\n`);
  chmodSync(process.env.CHROME_BIN, 0o755);
  await assert.rejects(launchBrowser({ startMs: 1_000 }), /did not start within 1 seconds\.\nstill starting/u);
  const pid = Number(readFileSync(join(folder, "pid"), "utf8"));
  const isThere = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (const end = Date.now() + 5_000; isThere() && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(isThere(), false);
});
