#!/usr/bin/env node
// Takes the pictures of the user guides.
//
// Those of Broam's pages need nothing but Chromium. Broam's own service measures a made-up week, which takes about a minute:
//
//   node scripts/capture-docs.mjs --font ./inter.woff2
//
// It writes budgets.png, open-budget.png, budget-by-type.png, expected-reset.png, first-budget.png, notifications.png,
// environments.png and reporting.png. `--font` is T3 Code's font, Inter Variable, as a WOFF2 file. Without it the text
// is in a font of the machine.
//
// Those of T3 Code Desktop and Kiroshi need both:
//
//   node scripts/capture-docs.mjs \
//     --kiroshi-url https://172.17.0.1:3784 \
//     --broam-url http://127.0.0.1:8420 \
//     --cdp-url http://127.0.0.1:9222
//
//   - plugin-connection.png (Kiroshi Controller -> Plugins -> Broam -> Settings -> Connections)
//   - message-waits.png (T3 Code Desktop -> a message that waits in the message box of a storefront thread)
//   - held-thread.png (T3 Code Desktop -> the same thread after Send and wait, with its details beside it)
//
// The last two need --thread-hash '#/<environment>/<thread>': a thread that has had one turn, whose budget has a share of 0%.
//
// Prerequisites of these three:
//   - Running Broam service, Xolotl (0.9.4+), Kiroshi Controller (0.7.0+) with @wyrd-company/kiroshi-plugin-broam
//     installed, and a joined T3 Code workspace with a synthetic project (e.g. storefront) using synthetic data only.
//   - Released T3 Code Desktop (0.1.18+) launched against that Kiroshi Controller with --remote-debugging-port=9222,
//     with a window of 1440 by 900, signed in as a synthetic operator (e.g. Alex Rivera), and paired to the
//     workspace's T3 Code server.
//   - Playwright installed in a scratch directory passed via --playwright-pkg (default: /tmp/pw/package.json).
//
// No script takes budget-row.png and message-kept.png.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  strict: true,
  options: {
    "kiroshi-url": { type: "string" },
    "broam-url": { type: "string" },
    "cdp-url": { type: "string", default: "http://127.0.0.1:9222" },
    font: { type: "string" },
    "thread-hash": { type: "string" },
    message: { type: "string", default: "Now add a test with three currencies" },
    only: { type: "string", default: "all" },
    "playwright-pkg": { type: "string", default: "/tmp/pw/package.json" },
    out: { type: "string", default: "docs/user/assets" },
  },
});

if (Boolean(values["kiroshi-url"]) !== Boolean(values["broam-url"])) {
  console.error("Usage: node scripts/capture-docs.mjs [--font <woff2>] [--out <dir>]\n       node scripts/capture-docs.mjs --kiroshi-url <url> --broam-url <url> [--cdp-url <url>] [--thread-hash <#/env/thread>] [--only plugin-connection|held-thread] [--playwright-pkg <path>] [--out <dir>]");
  process.exit(2);
}

const outDir = resolve(values.out);
mkdirSync(outDir, { recursive: true });
if (!values["kiroshi-url"]) {
  const { capturePages } = await import("./capture-pages.mjs");
  await capturePages(outDir, { font: values.font ?? null });
  process.exit(0);
}
const { chromium } = createRequire(resolve(values["playwright-pkg"]))("playwright");

// 1. Capture Kiroshi Controller -> Plugins -> Broam -> Settings -> Connections (plugin-connection.png)
async function capturePluginConnection() {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(`${values["kiroshi-url"].replace(/\/+$/u, "")}/controller`, { waitUntil: "networkidle" });
    const signIn = page.getByRole("button", { name: /Sign in/i }).or(page.getByRole("link", { name: /Sign in/i })).first();
    if (await signIn.isVisible().catch(() => false)) {
      await signIn.click();
      await page.waitForLoadState("networkidle");
    }
    await page.getByRole("link", { name: /Broam/i }).first().click();
    await page.getByRole("link", { name: "Settings" }).or(page.getByRole("tab", { name: "Settings" })).first().click();
    const addr = page.getByLabel("Address").or(page.locator("input[type=url]:visible, input[type=text]:visible").first());
    await addr.waitFor({ state: "visible" });
    await addr.fill(values["broam-url"]);
    const save = page.getByRole("button", { name: /Save connection/i });
    if (await save.isEnabled().catch(() => false)) {
      await save.click();
      await page.getByText(/Saved\. Broam can call it now\./i).waitFor({ state: "visible" });
    }
    await page.screenshot({ path: join(outDir, "plugin-connection.png") });
    console.log(`Wrote ${join(outDir, "plugin-connection.png")}`);
  } finally {
    await browser.close();
  }
}

// 2. Capture T3 Code Desktop -> a message that waits (message-waits.png), and after Send and wait the held thread (held-thread.png)
async function captureHeldThread(page) {
  if (!values["thread-hash"]) {
    console.log("Skipping message-waits.png and held-thread.png (pass --thread-hash #/<env>/<thread> once its budget has a share of 0%).");
    return;
  }
  await page.evaluate((h) => {
    location.hash = h;
  }, values["thread-hash"]);
  await page.waitForTimeout(1_500);

  await page.getByTestId("composer-editor").click();
  await page.keyboard.insertText(values.message);
  await page.keyboard.press("Enter");
  const choices = page.locator("[data-kiroshi-message-check]");
  const wait = choices.getByRole("button", { name: "Send and wait" });
  await wait.waitFor({ state: "visible" });
  await page.mouse.move(700, 10);
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(outDir, "message-waits.png") });
  console.log(`Wrote ${join(outDir, "message-waits.png")}`);

  await wait.click();
  await page.getByText("Limited", { exact: true }).first().waitFor({ state: "visible" });
  const details = page.locator('[data-kiroshi-contribution="wyrd.broam/thread-details"]');
  if ((await details.count()) === 0) await page.locator('button[aria-label="Toggle thread details panel"]').click();
  await details.getByRole("button", { name: /Held until/u }).waitFor({ state: "visible" });
  await choices.getByRole("button", { name: "Wait", exact: true }).waitFor({ state: "visible" });
  await page.mouse.move(700, 10);
  await page.waitForTimeout(1_000);
  await page.screenshot({ path: join(outDir, "held-thread.png") });
  console.log(`Wrote ${join(outDir, "held-thread.png")}`);
}

const runOnly = values.only;
if (runOnly === "all" || runOnly === "plugin-connection") await capturePluginConnection();
if (runOnly !== "plugin-connection") {
  const desktop = await chromium.connectOverCDP(values["cdp-url"]);
  try {
    const page = desktop.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith("t3code://app"));
    if (!page) throw new Error(`No t3code://app page found at ${values["cdp-url"]}`);
    page.setDefaultTimeout(15_000);
    if (runOnly === "all" || runOnly === "held-thread") await captureHeldThread(page);
  } finally {
    await desktop.close();
  }
}
