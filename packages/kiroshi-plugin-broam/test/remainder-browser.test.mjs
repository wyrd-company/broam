// Real Chromium tests of what the budget page shows and changes about the time to come: ready work and its
// order, promotions, held resets, and an epic beside its estimate. Every press is a real mouse or key press.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";

import { launchBrowser } from "./cdp.mjs";
import { createPageCallOperation, makeOverview, WS_BUILD, WS_DOCS } from "./fixtures.mjs";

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
/** Moves an item as Broam does. */
const reorder = (overview, { item, side, other }) => {
  const moved = overview.ready.find(({ id }) => id === item);
  overview.ready = overview.ready.filter((one) => one !== moved);
  overview.ready.splice(overview.ready.findIndex(({ id }) => id === other) + (side === "after" ? 1 : 0), 0, moved);
  overview["ready-revision"] += 1;
  return { result: { "undo-until": UNDO(), items: overview.ready.map(({ id }) => id), "ready-revision": overview["ready-revision"] } };
};

describe("the time to come, on the budget page", () => {
  let browser;
  before(async () => {
    browser = await launchBrowser();
  });
  after(() => browser?.close());

  /** Opens the page on `overview`, which a test changes as others or Broam would. What a person changes, `apply` puts into it. `read` can hold back an answer with it, or fail. */
  async function open(t, overview, { width = 1185, apply = () => undefined, read = (one) => one } = {}) {
    const calls = [];
    const callOperation = createPageCallOperation(async ({ action, payload }) => {
      if (action === "budgets") {
        reads += 1;
        return { result: { result: await read(structuredClone(overview)) } };
      }
      calls.push({ action, payload: structuredClone(payload) });
      return { result: (await apply(action, payload)) ?? { result: { "undo-until": UNDO() } } };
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
      choose: async (name, value) => { await place(name); return page.evaluate(`(() => { const el = page.control(${JSON.stringify(name)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event(el.localName === "select" ? "change" : "input", { bubbles: true })); })()`); },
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

  test("a long unbroken product name keeps the share and percent sign together", async (t) => {
    const overview = makeOverview();
    overview.division.budgets[0].name = "Storefront".repeat(12);
    const { page } = await open(t, overview, { width: 1280 });
    const lines = await page.evaluate(`(() => {
      const share = page.root.querySelector(".d-top .d-num");
      const range = document.createRange();
      range.selectNodeContents(share);
      return [...range.getClientRects()].map((rect) => rect.top);
    })()`);
    assert.equal(lines.length, 1);
  });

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
        if (action === "ready.order") return reorder(overview, payload);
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
    assert.match(await s.text(".b-ready > li:nth-child(2)"), /^2accessibility-passUnassignedEvery provider/u, "a workflow says where it runs");
    await s.press("Move Search up");
    await s.until("page.text('.b-ready b').startsWith('Billing | Search')");
    // The focus stays with the item, so the same key moves it on.
    await s.until("page.focused() === 'Move Search up'");
    await s.key("Enter", "\r");
    await s.until("page.text('.b-ready b').startsWith('Search | Billing')");
    assert.deepEqual(s.of("ready.order"), [{ item: "ready-3", side: "before", other: "ready-2" }, { item: "ready-3", side: "before", other: "ready-1" }]);
    await s.until("page.focused() === 'Move Search down'");
    await s.press("Take Billing out");
    await s.until("!page.text('#ready').includes('Billing')");
    assert.deepEqual(s.of("ready.remove"), [{ item: "ready-1" }]);
    await s.press("Undo Billing: taken out of ready work");
    await s.until("page.text('.b-toasts').includes('Undone')");
    assert.equal(await s.page.evaluate("page.root.querySelectorAll('dialog, [role=dialog]').length"), 0);
  });

  test("each state of ready work says what it does, including what nobody began", async (t) => {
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
    assert.match(await row(1), /^FirstaEvery providerRunning\. Given 2% of Antigravity's Gemini models at \d\d:05, 0\.8% used$/u);
    assert.match(await row(2), /^SecondbEvery providerGiven 2% of Antigravity's Gemini models at \d\d:05$/u);
    assert.equal(await row(3), "ThirdcEvery providerNext");
    assert.equal(await row(4), "FourthdEvery providerWaiting");
    assert.ok(!(await s.text(".b-pool")).includes("not begun"));

    overview.ready[1] = owner("b", "Second", { state: "not-picked-up", release, "next-try-at": at("10:05") });
    for (const pool of overview.division.pools) pool["above-reserve"] = -1;
    await s.renew();
    assert.match(await row(2), /^SecondbEvery providerNo environment began it at \d\d:05\. Next try after \d\d:05$/u);
    assert.equal(await row(3), "ThirdcEvery providerNext", "Broam alone says what is next");

    assert.deepEqual(s.calls, []);
  });

  test("work that last ran where nobody answers says so, and shows that environment", async (t) => {
    const overview = makeOverview();
    overview.ready = [owner("a", "First", { state: "next", "waits-for": { kind: "workspace", id: WS_DOCS, name: "docs-box" } }), owner("b", "Second", { state: "waiting" })];
    overview.workspaces[1]["unreachable-since"] = "2027-03-07T09:00:00Z";
    const s = await open(t, overview);
    assert.equal(await s.text(".b-ready > li:nth-child(1) .b-grow"), "FirstaEvery providerLast seen on docs-box, which can’t be reached, so it starts nowhere else");
    await s.press("Show docs-box");
    await s.until("page.root.activeElement?.closest('[id]')?.id.includes('" + WS_DOCS + "')");
    assert.equal(await s.page.evaluate("page.root.activeElement.dataset.action"), "ws-open");
    overview.ready[0]["waits-for"] = null;
    await s.press("Budgets");
    await s.renew();
    assert.equal(await s.text(".b-ready > li:nth-child(1) .b-grow"), "FirstaEvery providerNext");
    assert.equal(await s.page.evaluate("page.control('Show docs-box')"), null);
    assert.deepEqual(s.calls, []);
  });

  test("work that no event can begin says so, and since when", async (t) => {
    const since = "2027-03-07T09:05:00Z";
    const overview = makeOverview({ "events-stopped": { since }, ready: [owner("a", "First", { state: "next", "waits-for": { kind: "events", since } }), owner("b", "Second", { state: "not-picked-up", release: { pool: GEMINI, amount: 2, used: 0, at: since }, "next-try-at": "2027-03-07T10:05:00Z", "waits-for": { kind: "events", since: null } })] });
    const s = await open(t, overview);
    assert.match(await s.text(".b-ready > li:nth-child(1) .b-grow"), /^FirstaEvery providerWaits for NATS since Sun (?:\d+ \w+ )?\d\d:05$/u);
    assert.equal(await s.text(".b-ready > li:nth-child(2) .b-grow"), "SecondbEvery providerWaits for NATS, which is not set up");
    assert.equal(await s.page.evaluate("[...page.root.querySelectorAll('.b-ready button')].some((el) => el.textContent === 'Show')"), false);
    // Broam can still call it running for a while after its work ended.
    overview.ready[1] = owner("b", "Second", { state: "running", release: { pool: GEMINI, amount: 2, used: 0.8, at: since }, "waits-for": { kind: "events", since } });
    await s.renew();
    assert.match(await s.text(".b-ready > li:nth-child(2) .b-grow"), /^SecondbEvery providerWaits for NATS since Sun (?:\d+ \w+ )?\d\d:05$/u);
  });

  test("the bar holds back what is left of the reserve, and less than half a percent is nothing that would go unused", async (t) => {
    const overview = makeOverview();
    const { pools, reserve } = overview.division;
    const gemini = pools.findIndex(({ id }) => id === GEMINI);
    pools[gemini]["above-reserve"] = 0.4;
    Object.assign(reserve.pools.find(({ pool }) => pool === "claude/7d"), { share: 10, left: 4 });
    const s = await open(t, overview);
    const widths = () => s.page.evaluate("[...page.root.querySelectorAll('.b-week')].map((el) => el.querySelector('.b-reserve')?.style.inlineSize ?? null)");
    assert.deepEqual((await widths())[pools.findIndex(({ id }) => id === "claude/7d")], "4%");
    assert.ok(!(await s.text("*")).includes("would go unused"));
    pools[gemini]["above-reserve"] = 0.5;
    reserve.pools.find(({ pool }) => pool === "claude/7d").left = 0;
    await s.renew();
    await s.sees("1% would go unused");
    assert.equal((await widths())[pools.findIndex(({ id }) => id === "claude/7d")], null);
  });

  test("a press on ready work counts only for what was under it", async (t) => {
    const list = () => [owner("billing", "Billing", { id: "r-1" }), owner("storefront", "Storefront", { id: "r-2" })];
    const moved = makeOverview({ ready: list() });
    const order = await open(t, moved, { apply: (_action, payload) => reorder(moved, payload) });
    assert.deepEqual(await order.split("Move Billing down", "ready.order", () => void moved.ready.splice(1, 0, owner("docs", "Docs", { id: "r-3" }))), { item: "r-1", side: "after", other: "r-3" });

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

  test("each press on an arrow moves the item on, before Broam has answered and with an overview from before it", async (t) => {
    const overview = makeOverview({ ready: ["a", "b", "c", "d"].map((id) => owner(id, id.toUpperCase())) });
    let late = null;
    const s = await open(t, overview, {
      apply: async (_action, payload) => {
        await wait(150);
        return reorder(overview, payload);
      },
      read: async (one) => {
        await late?.promise;
        return one;
      },
    });
    const order = () => s.text(".b-ready b");
    late = Promise.withResolvers();
    await s.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await wait(50);
    await s.page.evaluate("page.control('Move D up').focus()");
    for (let press = 0; press < 3; press++) await s.key("Enter", "\r");
    await s.until("page.text('.b-ready b') === 'D | A | B | C'");
    assert.deepEqual(s.of("ready.order"), ["c", "b", "a"].map((other) => ({ item: "d", side: "before", other })));
    // An answer that was read before the moves takes none of them back, and nobody has to wait for a new one.
    late.resolve();
    await wait(150);
    assert.equal(await order(), "D | A | B | C");
    await s.press("Move C up");
    await s.until("page.text('.b-ready b') === 'D | A | C | B'");
    assert.deepEqual(s.of("ready.order").at(-1), { item: "c", side: "before", other: "b" });
    // What somebody else moved comes with the next overview.
    reorder(overview, { item: "a", side: "after", other: "b" });
    await s.renew();
    assert.equal(await order(), "D | C | B | A");
  });

  test("a move whose answer was lost shows the order as Broam has it, not as it was at the first try", async (t) => {
    const overview = makeOverview({ ready: ["a", "b", "c"].map((id) => owner(id, id.toUpperCase())) });
    let first = null;
    const answer = Promise.withResolvers();
    let isHeld = false;
    const s = await open(t, overview, {
      read: async (one) => (isHeld ? (await answer.promise, one) : one),
      apply: (_action, payload) => {
        if (first === null) first = reorder(overview, payload);
        else if (isLost === false) return first;
        throw Object.assign(new Error("gone"), { code: "backend_failed" });
      },
    });
    let isLost = true;
    await s.press("Move C up");
    await s.sees("Outcome unknown: C: moved up");
    assert.equal(await s.page.evaluate("page.control('Move A down').disabled"), true, "nothing is moved on top of what nobody knows");
    reorder(overview, { item: "a", side: "after", other: "b" });
    await s.renew();
    isLost = false;
    isHeld = true;
    await s.press("Try again");
    await s.sees("C: moved up", ".b-toasts");
    assert.equal(await s.text(".b-ready b"), "C | B | A");
    answer.resolve();
    assert.equal(new Set(s.calls.map(({ payload }) => payload["change-id"])).size, 1);
  });

  test("an answer that comes again by itself takes back nothing that others moved since, and the press after it counts", async (t) => {
    const overview = makeOverview({ ready: ["a", "b", "c", "d"].map((id) => owner(id, id.toUpperCase())) });
    let first = null;
    const again = Promise.withResolvers();
    const s = await open(t, overview, {
      apply: async (_action, payload) => {
        if (first !== null) return payload.item === "c" ? (await again.promise, first) : reorder(overview, payload);
        first = reorder(overview, payload);
        throw Object.assign(new Error("gone"), { code: "backend_failed" });
      },
    });
    await s.press("Move C up");
    await s.sees("Checking whether C: moved up was saved");
    reorder(overview, { item: "a", side: "after", other: "d" });
    await s.renew();
    assert.equal(await s.text(".b-ready b"), "C | B | D | A");
    // In the order of the first answer, this item is the first and could not move up.
    await s.press("Move A up");
    again.resolve();
    await s.until("page.text('.b-ready b') === 'C | B | A | D'");
    assert.deepEqual(s.of("ready.order").at(-1), { item: "a", side: "before", other: "d" });
    assert.equal(s.calls.length, 3);
  });

  test("a promotion is recorded until the end of a day, changed and removed", async (t) => {
    const overview = makeOverview();
    const [claude] = overview.division.pools;
    const s = await open(t, overview, {
      apply: (action, payload) => {
        claude.promotion = action === "promotion.save" ? payload.promotion : null;
      },
    });
    await s.page.evaluate('page.root.querySelector("[data-focus=provider-open-claude][aria-expanded=false]")?.click()');
    await s.press("Add promotion");
    await s.choose("Claude’s limit multiplier", "3");
    await s.choose("Last day", "2027-03-20");
    await s.press("Save");
    await s.sees("3× until 20 March");
    const [saved] = s.of("promotion.save");
    const lastMinute = await s.page.evaluate("new Date(2027, 2, 20, 23, 59).toISOString()");
    assert.deepEqual(saved, { pools: ["claude/7d"], promotion: { factor: 3, until: lastMinute.replace(".000Z", "Z") } });
    await s.press("3× until 20 March");
    assert.equal(await s.page.evaluate("page.control('Last day').value"), "2027-03-20");
    await s.press("Remove");
    await s.until("page.text('.b-pool').indexOf('until') === -1");
    assert.deepEqual(s.of("promotion.remove"), [{ pools: ["claude/7d"] }]);
    await s.until("page.focused().startsWith('Undo Claude: promotion removed') || page.focused() === 'Add promotion'");
  });

  test("a promotion that somebody else changes is shown in the open form, and no press lands on it", async (t) => {
    const overview = makeOverview();
    const [claude] = overview.division.pools;
    claude.promotion = { factor: 2, until: "2027-03-20T20:00:00Z" };
    const s = await open(t, overview);
    await s.page.evaluate('page.root.querySelector("[data-focus=provider-open-claude][aria-expanded=false]")?.click()');
    await s.press("2× until 20 March");
    claude.promotion = { factor: 2.5, until: "2027-03-22T20:00:00Z" };
    await s.renew();
    assert.equal(await s.page.evaluate("page.control('Claude’s limit multiplier').value"), "2.5", "an untouched form follows");
    assert.ok(!(await s.text(".b-promo")).includes("changed"));
    await s.choose("Claude’s limit multiplier", "3");
    const removed = await s.split("Remove", "promotion.remove", () => void (claude.promotion = { factor: 1.5, until: "2027-03-25T20:00:00Z" }));
    assert.deepEqual(removed, { pools: ["claude/7d"] });

    claude.promotion = { factor: 2, until: "2027-03-20T20:00:00Z" };
    const other = await open(t, overview);
    await other.page.evaluate('page.root.querySelector("[data-focus=provider-open-claude][aria-expanded=false]")?.click()');
    await other.press("2× until 20 March");
    await other.choose("Claude’s limit multiplier", "3");
    const saved = await other.split("Save", "promotion.save", () => void (claude.promotion = { factor: 1.5, until: "2027-03-25T20:00:00Z" }));
    await other.until("page.control('Undo Claude: 1.5× until 25 March') !== null");
    assert.equal(saved.promotion.factor, 1.5, "what it says is what it sends");
  });

  test("a held reset says what it is for and how many there are, and at the top when to claim one and why", async (t) => {
    const overview = makeOverview({
      resets: [
        { provider: { id: "claude", name: "Claude" }, name: "Fable reset", refills: ["claude/7d-fable"], count: 2, "expires-at": "2027-03-19T12:00:00Z", "claim-by": null, because: null, pool: null },
        { provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: null, count: 1, "expires-at": null, "claim-by": null, because: null, pool: null },
      ],
    });
    overview.division.pools.push({ ...overview.division.pools[0], id: "claude/7d-fable", window: "7d-fable", name: "Claude Fable", "full-name": "Claude Fable" });
    const s = await open(t, overview);
    await s.page.evaluate('page.root.querySelector("[data-focus=provider-open-claude][aria-expanded=false]")?.click()');
    assert.ok(!(await s.text("*")).includes("Claim "), "one that is not due stands in its list alone");
    assert.match(await s.text(".b-reset"), /^2 Fable resets · Expires Fri 19 March \d\d:00 \| 1 Claude reset · Limit unknown · Does not expire$/u);
    Object.assign(overview.resets[0], { "claim-by": overview.at, because: "runs-out", pool: "claude/7d-fable" });
    Object.assign(overview.resets[1], { "claim-by": "2027-03-08T12:00:00Z", because: "expires", "expires-at": "2027-03-08T12:00:00Z" });
    await s.renew();
    assert.match(await s.text(".b-reset"), /Claim now\. Claude Fable is down to its reserve \|/u);
    assert.match(await s.text(".b-reset"), /Claim by Mon \d\d:00\. It expires then/u);
    assert.match(await s.text(".b-reset:first-child"), /Claim now\. Claude Fable is down to its reserve$/u);
    overview.resets = [];
    await s.renew();
    assert.ok(!(await s.text("*")).includes("Claim"));
    assert.deepEqual(s.calls, []);
  });

  test("a page that is not current tells nobody to claim a reset, and still shows it", async (t) => {
    const overview = makeOverview({ resets: [{ provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: ["claude/5h", "claude/7d"], count: 1, "expires-at": "2027-03-19T12:00:00Z", "claim-by": "2027-03-07T09:00:00Z", because: "runs-out", pool: "claude/7d" }] });
    let isGone = false;
    const s = await open(t, overview, {
      read: (one) => {
        if (isGone) throw Object.assign(new Error("gone"), { code: "backend_failed" });
        return one;
      },
    });
    await s.page.evaluate('page.root.querySelector("[data-focus=provider-open-claude][aria-expanded=false]")?.click()');
    await s.sees("Claim now");
    overview.resets = [];
    isGone = true;
    await s.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await s.sees("Broam can’t be reached");
    assert.match(await s.text(".b-alert"), /Figures from \d\d:/u);
    assert.match(await s.text(".b-reset"), /^1 Claude reset · Expires Fri 19 March \d\d:00$/u);

    assert.ok(!(await s.text("*")).includes("Claim "), "neither at the top nor in the list");
    isGone = false;
    overview.resets = [{ provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: ["claude/5h", "claude/7d"], count: 1, "expires-at": "2027-03-19T12:00:00Z", "claim-by": "2027-03-07T09:00:00Z", because: "runs-out", pool: "claude/7d" }];
    await s.press("Retry");
    await s.sees("Claim now");

    // A page that nobody looked at for minutes has only what was last seen, until its next answer.
    const answer = Promise.withResolvers();
    let isHeld = false;
    const other = await open(t, overview, { read: async (one) => (isHeld ? (await answer.promise, one) : one) });
    await other.page.evaluate('page.root.querySelector("[data-focus=provider-open-claude][aria-expanded=false]")?.click()');
    await other.sees("Claim now");
    isHeld = true;
    await other.page.evaluate("(() => { const now = Date.now(); Date.now = () => now + 5 * 60_000; document.dispatchEvent(new Event('visibilitychange')); })()");
    await other.until("!page.text('*').includes('Claim ')");
    answer.resolve();
    await other.sees("Claim now");
  });

  test("an epic says what it needs this week and where it gets to, beside a week that leaves some over", async (t) => {
    const overview = makeOverview();
    const epic = overview.division.budgets.find(({ id }) => id === "storefront/checkout-epic");
    const own = epic.pools.find(({ pool }) => pool === GEMINI).own;
    Object.assign(own, { used: 3, forecast: 12 });
    epic.estimate.pools.push({ pool: GEMINI, estimated: 30, needs: 30, "still-needs": 27, short: 12, used: [{ "work-type": "building", used: 3 }] });
    const s = await open(t, overview);
    await s.press("Checkout");
    // The day has its date beside it as long as it is a week or more away from when this runs.
    const est = async (n) => (await s.text(`.b-est:nth-of-type(${n}) .b-est-top`)).replaceAll("Mon 8 March", "Mon");
    assert.match(await est(3), /^Gemini models3 of 18%Needs 30% this week, 12% more than its share\. On course for 12% by Mon$/u);
    assert.ok((await s.text(".b-pool")).includes("33% would go unused"));
    assert.match(await est(2), /Needs 46% this week, 6% more than its share\. On course for 41% by Mon\. Estimate 34%/u);
    // Before the work begins and after, with work in weeks before and without, short of its share and not.
    const gemini = epic.estimate.pools.at(-1);
    for (const [used, forecast, estimated, needs, short, says] of [
      [3, 30, 30, 30, 0, "3 of 18%Needs 30% this week"],
      [0, 0, 40, 20, 2, "0 of 18%Needs 20% this week, 2% more than its share. On course for 0% by Mon. Estimate 40%"],
      [0, null, 12, 12, 0, "0 of 18%Needs 12% this week"],
      [0, null, 40, 0, 0, "0 of 18%Needs 0% this week. Estimate 40%"],
      [4, 9, 40, 16, 0, "4 of 18%Needs 16% this week. On course for 9% by Mon. Estimate 40%"],
      [18.4, 18.4, 25, 25, 7, "18.4 of 18%Needs 25% this week, 7% more than its share. On course for 18.4% by Mon"],
      [8, 8, 8, 8, 0, "8 of 18%Needs 8% this week"],
    ]) {
      Object.assign(own, { used, forecast });
      Object.assign(gemini, { estimated, needs, short, "still-needs": Math.round((needs - used) * 10) / 10, used: used === 0 ? [] : [{ "work-type": "building", used }] });
      await s.renew();
      assert.equal(await est(3), `Gemini models${says}`);
    }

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
      resets: [{ provider: { id: "claude", name: "Claude" }, name: "Claude reset", refills: null, count: 1, "expires-at": "2027-03-07T20:00:00Z", "claim-by": "2027-03-07T20:00:00Z", because: "expires", pool: null }],
    });
    const s = await open(t, overview, { width: 320 });
    await s.press("Checkout");
    await s.page.evaluate('page.root.querySelector("[data-focus=provider-open-claude][aria-expanded=false]")?.click()');
    await s.press("Add promotion");
    await s.press("Add work");
    const over = await s.page.evaluate("[...page.root.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > 321).map((el) => el.className?.baseVal ?? (el.className || el.localName))");
    assert.deepEqual(over, []);
    assert.equal(await s.page.evaluate("document.documentElement.scrollWidth"), 320);
  });
});
