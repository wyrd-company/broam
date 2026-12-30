// Real Chromium tests of what the budget page shows and changes about the time to come: ready work and its
// order, promotions, held resets, and an epic beside its estimate. Every press is a real mouse or key press.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";

import { launchBrowser } from "./cdp.mjs";
import { createBackendCallOperation, makeOverview, WS_BUILD, WS_DOCS } from "./fixtures.mjs";

const FRONTEND_SOURCE = readFileSync(new URL("../src/frontend.mjs", import.meta.url), "utf8");
const SHELL = `<!doctype html><html lang="en"><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>The budget page</title>
<style>:root { --background: #fff; --foreground: #18181b; --card: #fafafa; --popover: #fff; --primary: #2563eb; --primary-foreground: #fff; --muted-foreground: #71717a; --border: #e4e4e7; --input: #d4d4d8; --ring: #2563eb; --warning: #d97706; --warning-foreground: #b45309; --info-foreground: #1d4ed8; } body { margin: 0; padding: 14px; font: 14px/20px system-ui; }</style>
<div id="page"></div>
<script type="module">
  import plugin from "/frontend.mjs";
  const settings = Object.freeze({ effective: {}, revisions: { baseRevision: 1, personalRevision: 1 } });
  const callOperation = async (operation, { target, input, signal }) => {
    const reply = await fetch("/api/call", { method: "POST", body: JSON.stringify({ operation, target, input }), signal });
    const body = await reply.json();
    if (!reply.ok) throw Object.assign(new Error(body.message), { code: body.code });
    return body;
  };
  const element = document.querySelector("#page");
  plugin.contributions.find(({ point }) => point === "sidebar-page").mount({ element, scope: { location: { path: "", search: {} } }, signal: new AbortController().signal, host: { callOperation, getSettings: () => settings, onSettingsChange: () => () => {}, openThread() {}, openSettings() {}, openPage() {}, navigate() {}, reportError() {} } });
  const root = element.shadowRoot;
  window.page = {
    root,
    text: (where = "*") => [...root.querySelectorAll(where === "*" ? ".broam" : where)].map((el) => el.textContent).join(" | "),
    control: (name) => [...root.querySelectorAll("button, select, input")].find((el) => el.getAttribute("aria-label") === name || el.textContent === name) ?? null,
    focused: () => root.activeElement?.getAttribute("aria-label") ?? root.activeElement?.textContent ?? null,
  };
</script></html>`;
const UNDO = () => new Date(Date.now() + 600_000).toISOString();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const owner = (id, name, more = {}) => ({ id, item: { kind: "owner", owner: id }, name, providers: null, state: "waiting", release: null, "next-try-at": null, "waits-for": null, ...more });
const GEMINI = "antigravity/gemini-weekly";

describe("the time to come, on the budget page", () => {
  let browser;
  before(async () => {
    browser = await launchBrowser();
  });
  after(() => browser?.close());

  /** Opens the page on `overview`, which a test changes as others or Broam would. What a person changes, `apply` puts into it. */
  async function open(t, overview, { width = 1185, apply = () => undefined } = {}) {
    const calls = [];
    const callOperation = createBackendCallOperation(async ({ action, payload }) => {
      if (action === "overview") {
        reads += 1;
        return { result: { result: structuredClone(overview) } };
      }
      calls.push({ action, payload: structuredClone(payload) });
      return { result: apply(action, payload) ?? { result: { "undo-until": UNDO() } } };
    });
    let reads = 0;
    const server = createServer(async (req, res) => {
      if (req.url === "/frontend.mjs") return res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(FRONTEND_SOURCE);
      if (req.url !== "/api/call") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(SHELL);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { operation, ...options } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      try {
        const out = await callOperation(operation, options);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
      } catch (error) {
        res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ code: error.code, message: error.message }));
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const page = await browser.newPage({ width, height: 900 });
    t.after(async () => {
      await page.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const until = async (expression, what = expression) => {
      for (const end = Date.now() + 5_000; Date.now() < end; await wait(25)) if (await page.evaluate(expression)) return;
      throw new Error(`Timed out: ${what} (focus: ${await page.evaluate('page.focused()')})\n${(await page.evaluate("page.text()")).slice(0, 1500)}\nCalls: ${JSON.stringify(calls)}`);
    };
    const place = async (name) => {
      await until(`(() => { const el = page.control(${JSON.stringify(name)}); el?.scrollIntoView({ block: "center" }); return !!el && !el.disabled; })()`, `control "${name}"`);
      return page.evaluate(`(() => { const r = page.control(${JSON.stringify(name)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    };
    const s = {
      page,
      calls,
      until,
      of: (action) => calls.filter((call) => call.action === action).map(({ payload: { "change-id": _id, ...payload } }) => payload),
      sees: (text, where = "*") => until(`page.text(${JSON.stringify(where)}).includes(${JSON.stringify(text)})`, `"${text}"`),
      text: (where) => page.evaluate(`page.text(${JSON.stringify(where)})`),
      down: async (name) => {
        const at = await place(name);
        await page.mouse("mousePressed", at.x, at.y);
        return () => page.mouse("mouseReleased", at.x, at.y);
      },
      press: async (name) => (await s.down(name))(),
      key: async (key, text) => {
        await page.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code: key, windowsVirtualKeyCode: { Enter: 13, Escape: 27 }[key], ...(text ? { text } : {}) });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key });
      },
      choose: (name, value) => page.evaluate(`(() => { const el = page.control(${JSON.stringify(name)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event(el.localName === "select" ? "change" : "input", { bubbles: true })); })()`),
      /** Reads the page's figures again, and waits until they are drawn. */
      renew: async () => {
        const before = reads;
        await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
        for (const end = Date.now() + 5_000; reads === before && Date.now() < end; await wait(10));
        await wait(120);
      },
      /** Presses a control while the page renews: with the same figures, and then with what `change` makes of them. */
      split: async (name, action, change) => {
        let release = await s.down(name);
        change();
        await s.renew();
        await release();
        await wait(150);
        assert.deepEqual(s.of(action), [], `${name}: what it does changed under the press`);
        release = await s.down(name);
        await s.renew();
        await release();
        for (const end = Date.now() + 5_000; s.of(action).length === 0 && Date.now() < end; await wait(20));
        return s.of(action)[0];
      },
    };
    await s.sees("Ready work");
    return s;
  }

  test("work is marked as ready, put in order and taken out, each with undo", async (t) => {
    const overview = makeOverview({ ready: [], planned: [{ owner: "storefront/search-epic", name: "Search", estimate: { tasks: 12, "finished-tasks": 0, "offers-share": 20, pools: [] } }] });
    const names = { billing: "Billing", "storefront/search-epic": "Search" };
    const s = await open(t, overview, {
      apply: (action, payload) => {
        if (action === "ready.add") {
          const { item } = payload;
          const id = `ready-${overview.ready.length + 1}`;
          overview.ready.push(item.kind === "owner" ? owner(item.owner, names[item.owner], { id, state: overview.ready.length === 0 ? "next" : "waiting" }) : { ...owner("x", item.workflow, { id }), item });
          return { result: { "undo-until": UNDO(), item: id } };
        }
        if (action === "ready.order") overview.ready = payload.items.map((id) => overview.ready.find((one) => one.id === id));
        if (action === "ready.remove") overview.ready = overview.ready.filter(({ id }) => id !== payload.item);
      },
    });
    for (const choice of ["owner:billing", `wf:${WS_BUILD}/accessibility-pass`, "owner:storefront/search-epic"]) {
      const count = overview.ready.length;
      await s.press("Add work");
      await s.until("page.control('Budget or workflow') !== null");
      await s.choose("Budget or workflow", choice);
      await s.press("Add");
      await s.until(`page.root.querySelectorAll(".b-ready > li").length === ${count + 1}`);
    }
    assert.deepEqual(s.of("ready.add"), [{ item: { kind: "owner", owner: "billing" } }, { item: { kind: "workflow", workspace: WS_BUILD, workflow: "accessibility-pass" } }, { item: { kind: "owner", owner: "storefront/search-epic" } }]);
    assert.match(await s.text(".b-ready > li:nth-child(2)"), /^2accessibility-passbuild-box/u, "a workflow says where it runs");
    await s.press("Move Search up");
    await s.until("page.text('.b-ready b').startsWith('Billing | Search')");
    // The focus stays with the item, so the same key moves it on.
    await s.until("page.focused() === 'Move Search up'");
    await s.key("Enter", "\r");
    await s.until("page.text('.b-ready b').startsWith('Search | Billing')");
    assert.deepEqual(s.of("ready.order").map(({ items }) => items), [["ready-1", "ready-3", "ready-2"], ["ready-3", "ready-1", "ready-2"]]);
    await s.until("page.focused() === 'Move Search down'");
    await s.press("Take Billing out");
    await s.until("!page.text('#ready').includes('Billing')");
    assert.deepEqual(s.of("ready.remove"), [{ item: "ready-1" }]);
    await s.press("Undo Billing: taken out of ready work");
    await s.until("page.text('.b-toasts').includes('Undone')");
    assert.equal(await s.page.evaluate("page.root.querySelectorAll('dialog, [role=dialog]').length"), 0);
  });

  test("each state of ready work says what it does, and what nobody began shows under its provider too", async (t) => {
    const overview = makeOverview();
    const at = (time) => `2027-03-07T${time}:00Z`;
    const release = { pool: GEMINI, amount: 2, used: 0, at: at("09:05") };
    overview.ready = [
      owner("a", "First", { state: "running", release: { ...release, used: 0.8 } }),
      owner("b", "Second", { state: "released", release }),
      owner("c", "Third", { state: "next" }),
      owner("d", "Fourth"),
    ];
    const s = await open(t, overview);
    const row = (n) => s.text(`.b-ready > li:nth-child(${n}) .b-grow`);
    assert.match(await row(1), /^FirstRunning on Gemini since \d\d:05\. 0\.8 of 2% used$/u);
    assert.match(await row(2), /^SecondOffered on Gemini at \d\d:05, not begun yet$/u);
    assert.equal(await row(3), "ThirdNext");
    assert.equal(await row(4), "Fourth");
    assert.ok(!(await s.text(".b-pool")).includes("not begun"));

    overview.ready[1] = owner("b", "Second", { state: "not-picked-up", release, "next-try-at": at("10:05") });
    for (const pool of overview.division.pools) pool["above-reserve"] = -1;
    await s.renew();
    assert.match(await row(2), /^SecondNo environment began it at \d\d:05\. Next try after \d\d:05$/u);
    assert.equal(await row(3), "ThirdNext, once something would go unused");
    await s.press("Ready work not begun");
    await s.until("page.focused() === 'Ready work'");
    assert.deepEqual(s.calls, []);
  });

  test("work that last ran where nobody answers says so, and shows that environment", async (t) => {
    const overview = makeOverview();
    overview.ready = [owner("a", "First", { state: "next", "waits-for": { id: WS_DOCS, name: "docs-box" } }), owner("b", "Second", { state: "waiting" })];
    overview.workspaces[1]["unreachable-since"] = "2027-03-07T09:00:00Z";
    const s = await open(t, overview);
    assert.equal(await s.text(".b-ready > li:nth-child(1) .b-grow"), "FirstLast seen on docs-box, which can’t be reached, so it starts nowhere else");
    await s.press("Show docs-box");
    await s.until("page.root.activeElement?.closest('[id]')?.id.includes('" + WS_DOCS + "')");
    assert.equal(await s.page.evaluate("page.root.activeElement.dataset.action"), "ws-rm");
    overview.ready[0]["waits-for"] = null;
    await s.renew();
    assert.equal(await s.text(".b-ready > li:nth-child(1) .b-grow"), "FirstNext");
    assert.equal(await s.page.evaluate("page.control('Show docs-box')"), null);
    assert.deepEqual(s.calls, []);
  });

  test("a press on ready work counts only for what was under it", async (t) => {
    const list = () => [owner("billing", "Billing", { id: "r-1" }), owner("storefront", "Storefront", { id: "r-2" })];
    const moved = makeOverview({ ready: list() });
    const order = await open(t, moved);
    assert.deepEqual(await order.split("Move Billing down", "ready.order", () => void moved.ready.push(owner("docs", "Docs", { id: "r-3" }))), { items: ["r-2", "r-1", "r-3"] });

    const removed = makeOverview({ ready: list() });
    const remove = await open(t, removed);
    assert.deepEqual(await remove.split("Take Billing out", "ready.remove", () => void (removed.ready[0] = owner("billing", "Billing", { id: "r-9" }))), { item: "r-9" });

    const added = makeOverview({ ready: [] });
    const add = await open(t, added, { apply: () => ({ result: { "undo-until": UNDO(), item: "r-2" } }) });
    await add.press("Add work");
    await add.choose("Budget or workflow", "owner:billing");
    assert.deepEqual(await add.split("Add", "ready.add", () => void added.ready.push(owner("billing", "Billing", { id: "r-1" }))), { item: { kind: "owner", owner: "storefront" } });
    assert.deepEqual(add.of("ready.add").length, 1);
  });

  test("a promotion is recorded until the end of a day, changed and removed", async (t) => {
    const overview = makeOverview();
    const [claude] = overview.division.pools;
    const s = await open(t, overview, {
      apply: (action, payload) => {
        claude.promotion = action === "promotion.save" ? payload.promotion : null;
      },
    });
    await s.press("Add promotion");
    await s.choose("Claude’s limit multiplier", "3");
    await s.choose("Last day", "2027-03-20");
    await s.press("Save");
    await s.sees("3× until 20 March");
    const [saved] = s.of("promotion.save");
    const lastMinute = await s.page.evaluate("new Date(2027, 2, 20, 23, 59).toISOString()");
    assert.deepEqual(saved, { pool: "claude/7d", promotion: { factor: 3, until: lastMinute.replace(".000Z", "Z") } });
    await s.press("3× until 20 March");
    assert.equal(await s.page.evaluate("page.control('Last day').value"), "2027-03-20");
    await s.press("Remove");
    await s.until("page.text('.b-pool').indexOf('until') === -1");
    assert.deepEqual(s.of("promotion.remove"), [{ pool: "claude/7d" }]);
    await s.until("page.focused().startsWith('Undo Claude: promotion removed') || page.focused() === 'Add promotion'");
  });

  test("a promotion that somebody else changes is shown in the open form, and no press lands on it", async (t) => {
    const overview = makeOverview();
    const [claude] = overview.division.pools;
    claude.promotion = { factor: 2, until: "2027-03-20T20:00:00Z" };
    const s = await open(t, overview);
    await s.press("2× until 20 March");
    claude.promotion = { factor: 2.5, until: "2027-03-22T20:00:00Z" };
    await s.renew();
    assert.equal(await s.page.evaluate("page.control('Claude’s limit multiplier').value"), "2.5", "an untouched form follows");
    assert.ok(!(await s.text(".b-promo")).includes("changed"));
    await s.choose("Claude’s limit multiplier", "3");
    const removed = await s.split("Remove", "promotion.remove", () => void (claude.promotion = { factor: 1.5, until: "2027-03-25T20:00:00Z" }));
    assert.deepEqual(removed, { pool: "claude/7d" });

    claude.promotion = { factor: 2, until: "2027-03-20T20:00:00Z" };
    const other = await open(t, overview);
    await other.press("2× until 20 March");
    await other.choose("Claude’s limit multiplier", "3");
    const saved = await other.split("Save", "promotion.save", () => void (claude.promotion = { factor: 1.5, until: "2027-03-25T20:00:00Z" }));
    await other.until("page.control('Undo Claude: 1.5× until 25 March') !== null");
    assert.equal(saved.promotion.factor, 1.5, "what it says is what it sends");
  });

  test("a held reset says at the top by when a person has to claim it, and why", async (t) => {
    const overview = makeOverview({
      resets: [
        { provider: { id: "claude", name: "Claude" }, count: 1, "expires-at": "2027-03-19T00:00:00Z", "claim-by": "2027-03-09T12:00:00Z", because: "runs-out", pool: "claude/7d" },
        { provider: { id: "codex", name: "Codex" }, count: 2, "expires-at": "2027-03-19T12:00:00Z", "claim-by": null, because: null, pool: null },
      ],
    });
    const s = await open(t, overview);
    assert.match(await s.text(".b-alert"), /Claim a Claude reset by Tue \d\d:00\. Claude is down to its reserve then\. Broam does not claim it\./u);
    assert.ok(!(await s.text(".b-alert")).includes("Codex"), "one that is not due stands in its list alone");
    assert.match(await s.text("#resets li:nth-child(2)"), /^2 Codex resetsExpires 19 March$/u);
    overview.resets[0]["claim-by"] = overview.at;
    Object.assign(overview.resets[1], { "claim-by": "2027-03-08T12:00:00Z", because: "expires", "expires-at": "2027-03-08T12:00:00Z" });
    await s.renew();
    assert.match(await s.text(".b-alert"), /Claim a Claude reset now\. Claude is down to its reserve\. Broam/u);
    assert.match(await s.text(".b-alert"), /Claim a Codex reset by Mon \d\d:00\. It expires then\./u);
    overview.resets = [];
    await s.renew();
    assert.ok(!(await s.text("*")).includes("Claim"));
    assert.deepEqual(s.calls, []);
  });

  test("an epic says what it needs to finish and where it gets to this week, beside a week that leaves some over", async (t) => {
    const overview = makeOverview();
    const epic = overview.division.budgets.find(({ id }) => id === "storefront/checkout-epic");
    const own = epic.pools.find(({ pool }) => pool === GEMINI).own;
    Object.assign(own, { used: 3, forecast: 12 });
    epic.estimate.pools.push({ pool: GEMINI, estimated: 30, needs: 30, "still-needs": 27, short: 12, used: [{ "work-type": "building", used: 3 }] });
    const s = await open(t, overview);
    await s.press("Checkout");
    const est = (n) => s.text(`.b-est:nth-of-type(${n}) .b-est-top`);
    assert.match(await est(3), /^Gemini3 of 18%Needs 30% to finish, 12% more than its share\. On course for 12% by Mon$/u);
    assert.ok((await s.text(".b-pool")).includes("33% would go unused"));
    assert.match(await est(2), /Needs 46% to finish, 6% more than its share, estimate 34%\. On course for 41% by Mon/u);
    own.forecast = 30;
    epic.estimate.pools.at(-1).short = 0;
    await s.renew();
    assert.match(await est(3), /Needs 30% to finish$/u);

    // Raising the share is for what Broam offers now.
    const release = await s.down("Raise to 52%");
    epic.estimate["offers-share"] = 48;
    await s.renew();
    await release();
    await wait(100);
    assert.equal(await s.page.evaluate("page.root.querySelector('[data-focus^=\"row-share-\"][data-focus$=\"-input\"]')"), null);
    epic.estimate.pools = [];
    await s.renew();
    await s.sees("Not enough data for its estimate");
  });

  test("all of it fits a phone without sideways scrolling", async (t) => {
    const overview = makeOverview({
      ready: [owner("a", "PaymentReconciliationWithExternalStatementValidation", { state: "not-picked-up", release: { pool: GEMINI, amount: 2, used: 0, at: "2027-03-07T09:05:00Z" }, "next-try-at": "2027-03-07T10:05:00Z" }), { ...owner("b", "accessibility-pass", { id: "w" }), item: { kind: "workflow", workspace: WS_DOCS, workflow: "accessibility-pass" }, providers: [{ id: "claude", name: "Claude" }] }],
      resets: [{ provider: { id: "claude", name: "Claude" }, count: 1, "expires-at": "2027-03-19T00:00:00Z", "claim-by": "2027-03-09T12:00:00Z", because: "runs-out", pool: "claude/7d" }],
    });
    const s = await open(t, overview, { width: 320 });
    await s.press("Checkout");
    await s.press("Add promotion");
    await s.press("Add work");
    const over = await s.page.evaluate("[...page.root.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > 321).map((el) => el.className?.baseVal ?? (el.className || el.localName))");
    assert.deepEqual(over, []);
    assert.equal(await s.page.evaluate("document.documentElement.scrollWidth"), 320);
  });
});
