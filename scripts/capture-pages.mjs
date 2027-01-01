// Takes the pictures of Broam's pages for the user guides. Broam's own service answers the plugin's built page, on the
// made-up week of docs-week.ts, in a Chromium of its own. `capture-docs.mjs` calls it.
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DocsWeek, emptyInstallation, SHOWN } from "./docs-week.ts";
import { launchBrowser } from "../packages/kiroshi-plugin-broam/test/cdp.mjs";

const PLUGIN = new URL("../packages/kiroshi-plugin-broam/src/frontend.mjs", import.meta.url);
/** T3 Code's light theme, as far as the plugin uses it. */
const SHELL = `<!doctype html><meta charset="utf-8"><title>Broam</title><style>
@font-face { font-family: "Inter Variable"; font-weight: 100 900; src: url("/font.woff2"); }
:root { --background: #fcfcfc; --foreground: #18181b; --card: #fff; --popover: #fff; --primary: oklch(48.8% .217 264); --primary-foreground: #fff; --muted: #fafafa; --muted-foreground: #71717b; --border: #e4e4e7; --ring: var(--primary); --info: #2b7fff; --info-foreground: #1447e6; --success: #00bc7d; --success-foreground: #007a55; --warning: #fe9a00; --warning-foreground: #bb4d00; --error: #fb2c36; --error-foreground: #c10007; --destructive: var(--error); --destructive-foreground: var(--error-foreground); }
body { margin: 0; background: var(--background); color: var(--foreground); font: 14px/20px "Inter Variable", Inter, "Segoe UI", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
#cards { display: none; gap: 20px; align-items: flex-start; padding: 20px; inline-size: max-content; }
.card { inline-size: 280px; box-sizing: border-box; padding: 9px 20px 14px; border: 1px solid var(--border); border-radius: 16px; background: #fff; }
.card .row { display: flex; align-items: center; gap: 10px; min-block-size: 32px; inline-size: 100%; padding: 0; border: 0; background: none; font: inherit; font-size: 13px; text-align: start; color: var(--muted-foreground); }
.card .row > b { flex: 1; font-weight: 500; color: var(--foreground); }
.card .row[data-tone="warning"] { color: var(--warning-foreground); }
.card .row i { inline-size: 16px; block-size: 16px; background: currentColor; mask: var(--icon) center / contain no-repeat; }
.card .row::after { content: ""; inline-size: 6px; block-size: 6px; border: solid var(--muted-foreground); border-width: 0 1.5px 1.5px 0; rotate: -45deg; }
.card .row[aria-expanded="true"]::after { rotate: 45deg; }
#page { padding: 20px 24px 24px; }
</style><div id="page"></div><div id="cards"></div>`;

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Shows the plugin's page with the answers of a `Serving`, on its clock. */
export async function openPages(serving, { width = 1280, height = 900, scale = 2, font = null } = {}) {
  const server = createServer(async (request, response) => {
    if (request.url === "/call") {
      let body = "";
      for await (const part of request) body += part;
      const { action, payload } = JSON.parse(body);
      // The stand-ins are at ports of this machine, and a reader's servers have names.
      const answer = JSON.stringify(await serving.asked(action, payload)).replaceAll(serving.broam.url, "https://broam.example.com").replaceAll(/http:\/\/127\.0\.0\.1:\d+/gu, "https://t3code.example.com");
      response.end(answer);
    } else if (request.url === "/frontend.mjs") response.setHeader("content-type", "text/javascript").end(readFileSync(PLUGIN));
    else if (request.url === "/font.woff2") response.writeHead(font === null ? 404 : 200).end(font === null ? "" : readFileSync(font));
    else response.setHeader("content-type", "text/html; charset=utf-8").end(SHELL);
  }).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const browser = await launchBrowser();
  const page = await browser.newPage({ width, height });
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
  await page.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(`(async () => {
    const Real = Date, skew = ${serving.clock.now * 1000} - Real.now();
    window.Date = class extends Real { constructor(...given) { if (given.length) super(...given); else super(Real.now() + skew); } static now() { return Real.now() + skew; } };
    const { default: plugin } = await import("/frontend.mjs");
    const sidebar = plugin.contributions.find(({ point }) => point === "sidebar-page");
    const host = { getSettings: () => ({}), callOperation: async (_operation, { input }) => ({ result: await (await fetch("/call", { method: "POST", body: JSON.stringify(input) })).json() }) };
    let closing = null;
    window.dots = [];
    sidebar.observeDot({ ...host, signal: new AbortController().signal, setDot: (...dot) => window.dots.push(dot) });
    window.go = (path, search = {}) => {
      closing?.abort();
      closing = new AbortController();
      const element = document.createElement("div");
      document.querySelector("#page").replaceChildren(element);
      sidebar.mount({ element, scope: { location: { path, search } }, signal: closing.signal, host: { ...host, navigate: (to) => window.go(to.path ?? to, to.search ?? {}) } });
      window.root = element.shadowRoot;
    };
    // A thread's details: the plugin says what its row has, and T3 Code draws it.
    const parts = {
      iconButton: () => document.createElement("button"),
      row: ({ label, value, tone, activate, expanded }) => {
        const row = Object.assign(document.createElement("button"), { className: "row" });
        row.dataset.tone = tone ?? "";
        row.setAttribute("aria-expanded", String(expanded));
        row.addEventListener("click", activate);
        const icon = document.createElement("i");
        icon.style.setProperty("--icon", "url(data:image/svg+xml," + encodeURIComponent(sidebar.icon) + ")");
        const name = Object.assign(document.createElement("b"), { textContent: label });
        row.append(icon, name, value ?? "");
        return row;
      },
    };
    window.card = ({ workspace, thread }) => {
      const element = Object.assign(document.createElement("div"), { className: "card" });
      document.querySelector("#cards").append(element);
      const scope = { thread: { environmentId: workspace, threadId: thread }, project: null, isServerThread: true };
      plugin.contributions.find(({ point }) => point === "thread-details-widget").mount({ element, scope, signal: new AbortController().signal, host: { ...host, parts } });
    };
  })()`);
  const settle = () => wait(900);
  const find = (selector, words) => `(() => { const all = [...window.root.querySelectorAll(${JSON.stringify(selector)})]; const one = ${words === undefined ? "all[0]" : `all.find((el) => el.textContent.trim() === ${JSON.stringify(words)}) ?? all.find((el) => (el.getAttribute("aria-label") ?? el.textContent).includes(${JSON.stringify(words)}))`}; if (!one) throw new Error(${JSON.stringify(`${selector} ${words ?? ""} is not there`)}); return one; })()`;
  return {
    page,
    go: async (path, search) => (await page.evaluate(`window.go(${JSON.stringify(path)}, ${JSON.stringify(search ?? {})})`), await settle()),
    press: async (selector, words) => (await page.evaluate(`${find(selector, words)}.click()`), await settle()),
    fill: async (selector, value) => (await page.evaluate(`(() => { const field = ${find(selector)}; field.value = ${JSON.stringify(value)}; for (const type of ["input", "change"]) field.dispatchEvent(new Event(type, { bubbles: true })); })()`), await settle()),
    /** Draws a ring around what is about to be pressed, and brings it into view. Without a selector it takes the ring away. */
    point: (selector, words) => page.evaluate(`(() => {
      document.querySelector("#ring")?.remove();
      if (${selector === null}) return;
      const target = ${selector === null ? "null" : find(selector, words)};
      target.scrollIntoView({ block: "nearest" });
      const { x, y, width, height } = target.getBoundingClientRect();
      const ring = Object.assign(document.createElement("div"), { id: "ring" });
      ring.style.cssText = "position:fixed;z-index:9;pointer-events:none;border:3px solid #e11d48;border-radius:10px;left:" + (x - 5) + "px;top:" + (y - 5) + "px;width:" + (width + 4) + "px;height:" + (height + 4) + "px";
      document.body.append(ring);
    })()`),
    text: () => page.evaluate(`window.root.querySelector(".broam")?.innerText ?? window.root.textContent`),
    /** The page between the top of one element and the bottom of another, or all of it. */
    async picture(path, { from, to } = {}) {
      await page.evaluate(`document.activeElement?.blur?.(); window.root.activeElement?.blur?.()`);
      const y = from === undefined ? 0 : Math.floor(await page.evaluate(`${find(from)}.getBoundingClientRect().top + scrollY`));
      const end = Math.ceil(await page.evaluate(to === undefined ? `document.querySelector("#page").getBoundingClientRect().bottom + scrollY` : `${find(to)}.getBoundingClientRect().bottom + scrollY`));
      const { data } = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y, width, height: end - y, scale: 1 } });
      writeFileSync(path, Buffer.from(data, "base64"));
      console.log(`Wrote ${path}`);
    },
    /** The row of each thread's budget in its details, as it is and opened. */
    async cards(path, threads) {
      await page.evaluate(`document.querySelector("#page").style.display = "none"; document.querySelector("#cards").style.display = "flex"`);
      for (const { ref, isOpen } of threads) {
        await page.evaluate(`window.card(${JSON.stringify(ref)})`);
        await settle();
        if (isOpen) await page.evaluate(`document.querySelector(".card:last-child .row").click()`);
        await settle();
      }
      const { width: across, height: down } = await page.evaluate(`(({ width, height }) => ({ width, height }))(document.querySelector("#cards").getBoundingClientRect())`);
      const { data } = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.ceil(across), height: Math.ceil(down), scale: 1 } });
      writeFileSync(path, Buffer.from(data, "base64"));
      console.log(`Wrote ${path}`);
    },
    async close() {
      await browser.close();
      server.close();
    },
  };
}

/** Writes every picture of Broam's pages into a folder. */
export async function capturePages(out, { font = null } = {}) {
  const at = (name) => join(out, `${name}.png`);

  const first = await emptyInstallation();
  const form = await openPages(first, { font });
  await form.go("budgets");
  await form.press("button", "Add budget");
  await form.press("form label", "storefront");
  await form.fill("#af-name", "storefront");
  await form.fill("#af-share", "40");
  await form.picture(at("first-budget"), { to: "form" });
  await form.close();
  await first.stop();

  const week = await DocsWeek.start();
  await week.history();
  await week.friday();
  let pages = await openPages(week.serving, { font });
  await pages.go("budgets");
  await pages.picture(at("budgets"));
  await pages.press(".b-twist", "Checkout");
  await pages.picture(at("open-budget"), { from: `[id="row-storefront/checkout-epic"]`, to: ".b-est" });
  await pages.press(".b-twist", "Checkout");
  await pages.press("button", "Add budget");
  await pages.press("button", "Type of work");
  await pages.press("form label", "Review");
  await pages.fill("#af-share", "10");
  await pages.picture(at("budget-by-type"), { from: ".d-wrap", to: "form" });
  await pages.press("form button", "Cancel");
  await pages.press(".b-pool-top", "Codex");
  await pages.press("button", "Expect a reset");
  await pages.fill(".x-time", "18:00");
  await pages.picture(at("expected-reset"), { from: ".b-pool-top", to: "#row-storefront" });
  await pages.close();

  pages = await openPages(week.serving, { font });
  const [open, held] = [week.ref(SHOWN.open), week.ref(SHOWN.held)];
  await pages.cards(at("budget-row"), [{ ref: open }, { ref: open, isOpen: true }, { ref: held }, { ref: held, isOpen: true }]);
  await pages.close();

  pages = await openPages(week.serving, { font, width: 1440 });
  await pages.go("reporting");
  await pages.picture(at("reporting"));
  await pages.close();

  await week.needs();
  pages = await openPages(week.serving, { font });
  await pages.go("notifications");
  await pages.picture(at("notifications"));
  await pages.go("environments");
  await pages.press("button", "garden");
  await pages.picture(at("environments"));
  await pages.close();
  await week.stop();
}

/** Writes the two recordings of the guides into a folder: a budget for a type of work, and a reset that was announced. */
export async function captureRecordings(out, { font = null } = {}) {
  const week = await DocsWeek.start();
  await week.history();
  await week.friday();
  const record = async (name, play) => {
    const pages = await openPages(week.serving, { font, width: 1120, height: 680, scale: 1 });
    const folder = mkdtempSync(join(tmpdir(), "broam-recording-"));
    try {
      await pages.go("budgets");
      const shots = [];
      /** Keeps what the page shows for so many seconds. */
      const show = async (seconds) => {
        const { data } = await pages.page.send("Page.captureScreenshot", { format: "png" });
        const file = join(folder, `${String(shots.length).padStart(3, "0")}.png`);
        writeFileSync(file, Buffer.from(data, "base64"));
        shots.push(`file '${file}'\nduration ${seconds}`);
      };
      await play(pages, show);
      // The list needs the last one twice, or its time is lost.
      writeFileSync(join(folder, "shots.txt"), `${[...shots, shots.at(-1)].join("\n")}\n`);
      const path = join(out, `${name}.gif`);
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(folder, "shots.txt"), "-vf", "split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none", "-fps_mode", "vfr", path]);
      console.log(`Wrote ${path}`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      await pages.close();
    }
  };
  /** Shows where the press goes before it is made. */
  const press = async (pages, show, selector, words) => {
    await pages.point(selector, words);
    await show(0.9);
    await pages.press(selector, words);
    await pages.point(null);
    await show(1.1);
  };

  await record("budget-for-a-type", async (pages, show) => {
    await show(1.5);
    await press(pages, show, "button", "Add budget");
    await press(pages, show, "button", "Type of work");
    await press(pages, show, "form label", "Review");
    for (const share of [8, 10, 12]) {
      await pages.fill("#af-share", String(share));
      await show(0.5);
    }
    await press(pages, show, "form .b-switch", "Never borrows");
    await press(pages, show, "form button[type=submit]", "Add budget");
    await show(2.5);
  });
  await record("expect-a-reset", async (pages, show) => {
    await show(1.5);
    await press(pages, show, ".b-pool-top", "Codex");
    await press(pages, show, "button", "Expect a reset");
    for (const time of ["1", "18", "18:", "18:00"]) {
      await pages.fill(".x-time", time);
      await show(0.3);
    }
    await press(pages, show, ".x-form button", "Save");
    await show(2.5);
  });
  await week.stop();
}
