// Real Chromium tests of the check before a message is sent and the choices above the message box
// (`message-check`), with the built bundle and backend in a shell that keeps to Kiroshi's contract 1.3:
// two seconds for the check, one send for each control that the person really pressed, choices that last
// as long as the message, and `show`/`close` for a held thread. Every press is a real mouse or key press.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";

import { launchBrowser } from "./cdp.mjs";
import { createBackendCallOperation, makeThreadView, WS_BUILD } from "./fixtures.mjs";

const FRONTEND_SOURCE = readFileSync(new URL("../src/frontend.mjs", import.meta.url), "utf8");
const CARD_SOURCE = readFileSync(new URL("./details-card.mjs", import.meta.url), "utf8");
const SHELL = readFileSync(new URL("./composer-shell.html", import.meta.url), "utf8").replaceAll("%WORKSPACE%", WS_BUILD);

const CALLER = "caller-ana-opaque-key-0001";
const THREAD = { workspace: WS_BUILD, thread: "thread-address" };
const held = makeThreadView();

const blockedBy = (changes = {}) => ({ ...structuredClone(held.blocked), ...changes });
const checked = (blocked, changes = {}) => ({ result: { caller: CALLER, blocked, estimated: false, "read-at": "2027-03-07T09:58:10Z", ...changes } });
const free = makeThreadView({ state: "free", "held-run": null, blocked: null });
const granted = (payload) => ({
  result: {
    "undo-until": null,
    override: {
      id: `ov-${payload["change-id"]}`,
      thread: payload.thread,
      title: "Address form validation",
      budget: held.budget,
      by: "Ana Lee",
      at: "2027-03-07T10:00:01Z",
      amount: payload.amount,
      state: "open",
      pools: [{ pool: { id: "claude/7d", provider: "claude", name: "Claude", "full-name": "Claude" }, used: 0, until: "2027-03-10T09:00:00Z" }],
    },
  },
});
const lost = { lost: true };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let browser;

/**
 * Opens a thread. `broam` answers each action, with `{ result }` or `{ refused }`, `lost` for none, or a
 * promise. Everything asked of Broam is in `calls`, and everything T3 Code got is in `sent`.
 */
async function open(t, broam, { width = 900, height = 700, query = "" } = {}) {
  const calls = [];
  const callOperation = createBackendCallOperation(async ({ action, payload }) => {
    calls.push({ action, payload: structuredClone(payload) });
    const answer = await broam({ action, payload, calls });
    if (answer.lost) return { error: { code: "timeout", message: "Timed out." } };
    if (answer.signedOut) return { error: { code: "unauthenticated", message: "Your sign-in to Kiroshi ended." } };
    return { result: answer };
  });
  const server = createServer(async (req, res) => {
    if (req.url === "/details-card.mjs") return res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }).end(CARD_SOURCE);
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
  const page = await browser.newPage({ width, height });
  t.after(async () => {
    await page.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?${query}`);

  const until = async (expression, what = expression) => {
    for (const end = Date.now() + 5_000; Date.now() < end; await wait(25)) {
      const value = await page.evaluate(expression);
      if (value) return value;
    }
    throw new Error(`Timed out: ${what}\nChoices: ${await page.evaluate("shell.text()")}\nCalls: ${calls.map((c) => c.action).join(", ")}`);
  };
  const place = (name) =>
    until(`(() => { const el = shell.control(${JSON.stringify(name)}); if (!el) return null; el.scrollIntoView({ block: "nearest" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`, `control "${name}"`);
  const key = async (name, code = name, text) => {
    await page.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: name, code, windowsVirtualKeyCode: { Enter: 13, Escape: 27, Tab: 9, " ": 32 }[name] ?? 0, ...(text ? { text } : {}) });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code });
  };
  return {
    page,
    calls,
    until,
    place,
    key,
    of: (action) => calls.filter((c) => c.action === action).map((c) => c.payload),
    async press(name) {
      const { x, y } = await place(name);
      await page.mouse("mousePressed", x, y);
      await page.mouse("mouseReleased", x, y);
    },
    async down(name) {
      const at = await place(name);
      await page.mouse("mousePressed", at.x, at.y);
      return at;
    },
    async type(text) {
      await page.send("Input.insertText", { text });
    },
    async write(text) {
      await page.evaluate("document.querySelector('#message').focus()");
      await page.send("Input.insertText", { text });
      await key("Enter", "Enter", "\r");
    },
    sees: (text) => until(`shell.text().includes(${JSON.stringify(text)})`, `"${text}"`),
    gone: () => until("shell.text() === ''", "no choices"),
    text: () => page.evaluate("shell.text()"),
    draft: () => page.evaluate("document.querySelector('#message').value"),
    sent: () => page.evaluate("shell.sent"),
    renew: () => page.evaluate("document.dispatchEvent(new Event('visibilitychange'))"),
    count: async (action, n) => {
      for (const end = Date.now() + 5_000; Date.now() < end; await wait(25)) if (calls.filter((c) => c.action === action).length >= n) return;
      throw new Error(`Timed out: ${n} calls of ${action}`);
    },
  };
}

/** Broam for a thread that is over its budget and has not been held yet, until something is granted. */
const overBudget = (blocked = blockedBy(), more = {}) => {
  let isGranted = false;
  return async (call) => {
    const { action, payload } = call;
    if (more[action]) return more[action](call);
    if (action === "turn.check") return checked(isGranted ? null : blocked);
    if (action === "thread") return { result: makeThreadView({ state: isGranted ? "free" : "blocked", "held-run": null, blocked: isGranted ? null : blocked }) };
    if (action === "override.grant") {
      isGranted = true;
      return granted(payload);
    }
    return { result: { "undo-until": null } };
  };
};

describe("the check before a message is sent", () => {
  before(async () => {
    browser = await launchBrowser();
  });
  after(() => browser?.close());

  test("a message with nothing in its way goes at once, and only where it goes is told", async (t) => {
    const s = await open(t, async ({ action }) => (action === "turn.check" ? checked(null) : { result: free }));
    await s.write("My secret plan");
    await s.until("shell.sent.length === 1");
    assert.equal(await s.draft(), "");
    assert.deepEqual(s.of("turn.check"), [{ thread: THREAD, project: "project-store", "provider-instance": "claudeAgent", model: "claude-opus-5-6" }]);
    assert.ok(!JSON.stringify(s.calls).includes("secret"), "the message stays in the composer");
  });

  test("without Broam, or without an answer in time, the message goes as if the plugin were not there", async (t) => {
    const stopped = await open(t, async () => lost);
    await stopped.write("Go on");
    await stopped.until("shell.sent.length === 1");
    const refused = await open(t, async () => ({ refused: { code: "invalid-call", message: "No." } }));
    await refused.write("Go on");
    await refused.until("shell.sent.length === 1");
    const slow = await open(t, async ({ action }) => {
      if (action === "turn.check") await wait(2_600);
      return action === "turn.check" ? checked(blockedBy()) : { result: free };
    });
    const began = Date.now();
    await slow.write("Go on");
    await slow.until("shell.sent.length === 1");
    assert.ok(Date.now() - began < 2_500, `sent after ${Date.now() - began} ms`);
    await wait(800);
    assert.equal(await slow.text(), "", "a late answer shows nothing");
  });

  test("a message over the budget keeps its draft, with the reason, the time and every choice", async (t) => {
    const s = await open(t, overBudget());
    await s.write("Now fix the settings page");
    await s.sees("Checkout has used its 40% of Claude's week and 2.2% borrowed");
    const text = await s.text();
    assert.match(text, /Not sent\. Reopens Wed (?:\d+ \w+ )?\d\d:00/u);
    assert.match(text, /Continue with AntigravityGemini 3\.8 Flash · 25% left/u);
    for (const part of ["1%~1 h", "3%~3½ h", "5%~6 h", "Other", "No limituntil Wed", "Send and wait", "This thread 1.3%", "Ask what it needs", "~0.2%", "From the reserve, 10% left"]) assert.ok(text.includes(part), part);
    assert.equal(await s.draft(), "Now fix the settings page");
    assert.equal((await s.sent()).length, 0);
    assert.deepEqual([...new Set(s.calls.map((c) => c.action))].sort(), ["thread", "turn.check"], "nothing is asked or granted without a press");
    assert.equal(await s.page.evaluate("document.querySelectorAll('dialog, [role=dialog]').length + shell.root().querySelectorAll('dialog, [role=dialog]').length"), 0);
  });

  test("Send and wait sends the message as it is", async (t) => {
    const s = await open(t, overBudget());
    await s.write("Go on");
    await s.press("Send and wait");
    await s.until("shell.sent.length === 1");
    assert.deepEqual(await s.sent(), [{ messageId: "message-1", text: "Go on" }]);
    await s.gone();
  });

  test("an amount is granted for this thread and model, and then the message goes", async (t) => {
    let answer;
    const s = await open(t, overBudget(blockedBy(), { "override.grant": ({ payload }) => new Promise((resolve) => (answer = () => resolve(granted(payload)))) }));
    await s.write("Go on");
    const width = () => s.page.evaluate("shell.control('3%').offsetWidth + shell.control('Send and wait').offsetWidth");
    await s.sees("Send and wait");
    const before = await width();
    await s.press("3%");
    await s.count("override.grant", 1);
    assert.equal(await s.page.evaluate("shell.control('3%').getAttribute('aria-busy')"), "true");
    assert.equal(await width(), before, "nothing moves while it works");
    assert.equal(await s.page.evaluate("shell.control('1%').getAttribute('aria-disabled')"), "true");
    await s.press("1%");
    await s.press("Send and wait");
    assert.equal((await s.sent()).length, 0, "it waits for Broam");
    answer();
    await s.until("shell.sent.length === 1");
    const [grant, ...others] = s.of("override.grant");
    assert.equal(others.length, 0);
    assert.deepEqual({ ...grant, "change-id": "" }, { "change-id": "", thread: THREAD, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });
    await s.gone();
  });

  test("No limit and another amount are granted the same way, also from the keyboard", async (t) => {
    const s = await open(t, overBudget());
    await s.write("Go on");
    await s.press("No limit");
    await s.until("shell.sent.length === 1");
    assert.equal(s.of("override.grant")[0].amount, "no-limit");

    const typed = await open(t, overBudget());
    await typed.write("Go on");
    await typed.press("Other");
    await typed.until("shell.focused()?.id === 'broam-another-input'");
    await typed.key("Escape");
    await typed.until("shell.focused()?.textContent === 'Other'");
    assert.equal(await typed.draft(), "Go on", "Escape in the field closes only the field");
    assert.ok((await typed.text()).includes("Not sent"));
    await typed.press("Other");
    await typed.until("shell.focused()?.id === 'broam-another-input'");
    await typed.type("0.15");
    await typed.sees("From 0.1 to 100, in tenths");
    await typed.page.evaluate("shell.focused().select()");
    await typed.type("2.5");
    await typed.sees("~3 h");
    // Kiroshi counts no key in a field as a choice, so Enter goes to the button first.
    await typed.key("Enter", "Enter", "\r");
    await typed.until("shell.focused()?.textContent === 'Override'");
    assert.equal(typed.of("override.grant").length, 0);
    await typed.key("Enter", "Enter", "\r");
    await typed.until("shell.sent.length === 1");
    assert.equal(typed.of("override.grant")[0].amount, 2.5);
  });

  test("another provider takes the message with the model it names, and Broam grants nothing", async (t) => {
    const s = await open(t, overBudget());
    await s.write("Go on");
    await s.press("Continue with Antigravity");
    await s.until("shell.sent.length === 1");
    assert.deepEqual(await s.sent(), [{ messageId: "message-1", text: "Go on", model: { providerInstanceId: "antigravity", model: "gemini-3.8-flash" } }]);
    assert.deepEqual([...new Set(s.calls.map((c) => c.action))].sort(), ["thread", "turn.check"]);

    const without = await open(t, overBudget(), { query: "noModel" });
    await without.write("Go on");
    await without.sees("Send and wait");
    assert.ok(!(await without.text()).includes("Continue with"), "a model that T3 Code does not have is not offered");
  });

  test("Ask what it needs names the message, sends it, and shows the answer with its high number first", async (t) => {
    let stage = "blocked";
    const asked = (need, amounts = [1, 3, 5]) => blockedBy({ ask: null, need, override: { ...held.blocked.override, amounts } });
    const views = {
      blocked: () => makeThreadView({ state: "blocked", "held-run": null, blocked: blockedBy({ "another-provider": null, ask: null }) }),
      asking: () => makeThreadView({ state: "answering", running: true, blocked: { ...asked({ state: "asking", since: new Date(Date.now() - 4_000).toISOString() }), "another-provider": null } }),
      given: () => makeThreadView({ blocked: asked({ state: "given", low: 2, high: 4, what: "the settings page and one round of fixes", how: "10–16 steps at 0.2%" }, [4, 3, 5]) }),
      none: () => makeThreadView({ blocked: asked({ state: "none" }) }),
    };
    const s = await open(t, async ({ action }) => {
      if (action === "turn.check") return checked(blockedBy());
      if (action === "need.ask") {
        stage = "asking";
        return { result: { "undo-until": null } };
      }
      return { result: views[stage]() };
    });
    await s.write("Go on");
    await s.press("Ask what it needs");
    await s.until("shell.sent.length === 1");
    const [ask, ...others] = s.of("need.ask");
    assert.equal(others.length, 0);
    assert.deepEqual({ ...ask, "change-id": "" }, { "change-id": "", thread: THREAD, "provider-instance": "claudeAgent", model: "claude-opus-5-6", "message-id": "message-1" });
    await s.sees("Estimating");
    assert.match(await s.text(), /Estimating\d+ s/u);
    assert.ok(!(await s.text()).includes("Wait"), "there is nothing to fold away while it answers");
    assert.ok((await s.text()).includes("3%"), "the amounts can be pressed meanwhile");
    stage = "given";
    await s.renew();
    await s.sees("Needs 2–4%: the settings page and one round of fixes");
    assert.equal(await s.page.evaluate("shell.root().querySelector('.p-amounts button').textContent"), "4%~4½ h");
    assert.ok(await s.page.evaluate("shell.root().querySelector('.p-amounts button').classList.contains('p-first')"));
    stage = "none";
    await s.renew();
    await s.sees("No estimate");
  });

  test("a held thread that is opened shows the same choices in place of T3 Code's notice, and Wait folds them", async (t) => {
    let view = held;
    const s = await open(t, async ({ action, payload }) => {
      if (action === "thread") return { result: view };
      if (action === "override.grant") view = free;
      return action === "override.grant" ? granted(payload) : { result: { "undo-until": null } };
    }, { query: "limited" });
    await s.sees("Reopens Wed");
    assert.equal(await s.page.evaluate("shell.stockNoticeShown()"), false);
    assert.ok(!(await s.text()).includes("Not sent"));
    await s.press("Wait");
    await s.until("shell.focused()?.textContent === 'Options'");
    assert.match(await s.text(), /^Waits until Wed (?:\d+ \w+ )?\d\d:00Options$/u);
    assert.equal(await s.page.evaluate("shell.stockNoticeShown()"), false);
    view = makeThreadView({ blocked: blockedBy({ ask: null, need: { state: "given", low: 1, high: 2, what: "one fix", how: "6–9 requests at 0.2%" } }) });
    await s.renew();
    await s.sees("Needs 1–2%");
    assert.ok((await s.text()).startsWith("Waits until"), "it stays folded when the figures change");
    await s.press("Options");
    await s.press("3%");
    await s.gone();
    assert.equal(await s.page.evaluate("shell.stockNoticeShown()"), true, "what T3 Code says is its own again");
    assert.equal(s.of("override.grant")[0]["held-run"], "run-4a19");
    assert.equal((await s.sent()).length, 0);
  });

  test("a thread that only waits for another automated run has no choices, and one that also waits for its budget has no known time", async (t) => {
    const narrowed = { kind: "narrowed", text: "Another automated run holds Checkout's one place on Claude's week", pool: "claude/7d" };
    let view = makeThreadView({ blocked: blockedBy({ reasons: [narrowed], reopens: null, ask: null }) });
    const s = await open(t, async ({ action }) => (action === "turn.check" ? checked(null) : { result: view }), { query: "limited" });
    await s.count("thread", 1);
    await wait(200);
    assert.equal(await s.text(), "");
    assert.equal(await s.page.evaluate("shell.stockNoticeShown()"), true, "T3 Code's own notice stays");
    view = makeThreadView({ blocked: blockedBy({ reasons: [...held.blocked.reasons, narrowed], reopens: null }) });
    await s.renew();
    await s.sees("No known time");
    await s.press("Wait");
    await s.sees("Waits, no known time");
  });

  test("a held thread goes on with another provider, or is asked, naming the run it waits after", async (t) => {
    let view = held;
    const s = await open(t, async ({ action }) => {
      if (action === "thread") return { result: view };
      if (action === "need.ask") view = makeThreadView({ state: "answering", running: true, blocked: blockedBy({ ask: null, "another-provider": null, need: { state: "asking", since: new Date().toISOString() } }) });
      if (action === "thread.move") return { refused: { code: "not-held", message: "The thread changed since you saw it." } };
      return { result: { "undo-until": null } };
    }, { query: "limited" });
    await s.press("Continue with Antigravity");
    await s.sees("The thread changed since you saw it.");
    assert.deepEqual({ ...s.of("thread.move")[0], "change-id": "" }, { "change-id": "", thread: THREAD, "provider-instance": "antigravity", model: "gemini-3.8-flash", "held-run": "run-4a19" });
    await s.press("Ask what it needs");
    await s.sees("Estimating");
    assert.equal(s.of("need.ask")[0]["held-run"], "run-4a19");
    assert.ok(!("message-id" in s.of("need.ask")[0]));
  });

  test("a message for a running turn goes at once, and the reasons and amounts stay beside it", async (t) => {
    let isGranted = false;
    const s = await open(t, async ({ action, payload }) => {
      if (action === "turn.check") return checked(isGranted ? null : blockedBy());
      if (action === "override.grant") {
        isGranted = true;
        return granted(payload);
      }
      return { result: makeThreadView({ state: "blocked", "held-run": null, running: true, blocked: blockedBy({ "another-provider": null, ask: null }) }) };
    }, { query: "delivery=running-turn" });
    await s.write("And the tests");
    await s.until("shell.sent.length === 1");
    await s.sees("Message is in the running turn. Next turn: Wed");
    const text = await s.text();
    for (const part of ["Continue with", "Ask what it needs", "Send", "Wait"]) assert.ok(!text.includes(part), part);
    await s.press("5%");
    await s.gone();
    assert.equal(s.of("override.grant")[0].amount, 5);
    assert.equal((await s.sent()).length, 1, "nothing is sent again");

    isGranted = false;
    await s.write("One more");
    await s.sees("Next turn: Wed");
    await s.press("Hide");
    await s.gone();
    await s.write("And another");
    await s.sees("Next turn: Wed");
    await s.page.evaluate("shell.endTurn()");
    await s.gone();
  });

  test("a queued message says so, and a new thread's first message is overridden from its draft", async (t) => {
    const queued = await open(t, overBudget(), { query: "delivery=queue" });
    await queued.write("Then the changelog");
    await queued.sees("Not queued. Reopens Wed");
    await queued.press("Queue and wait");
    await queued.until("shell.sent.length === 1");

    const draft = await open(t, async ({ action, payload }) => {
      assert.notEqual(action, "thread", "Broam does not know a draft's thread");
      return action === "turn.check" ? checked(blockedBy({ ask: null, "small-threads": 9, override: { ...held.blocked.override, "minutes-for-each-percent": null } })) : granted(payload);
    }, { query: "draft" });
    await draft.write("Start here");
    await draft.sees("9 of 10 threads stay under 1%");
    assert.ok(!(await draft.text()).includes("Ask what it needs"));
    assert.ok(!(await draft.text()).includes("~"), "no time is made up");
    await draft.press("1%");
    await draft.until("shell.sent.length === 1");
    assert.deepEqual(draft.of("override.grant")[0].thread, { workspace: WS_BUILD, thread: "thread-draft-19" });
  });

  test("the provider's own limit leaves another provider and waiting, and an old reading says so", async (t) => {
    const own = await open(t, async ({ action }) => (action === "turn.check" ? checked(blockedBy({ reasons: [{ kind: "provider-limit", text: "Claude's own limit is reached", pool: "claude/7d" }], override: null, ask: null }), { estimated: true, "read-at": "2027-03-07T08:55:00Z" }) : { result: free }));
    await own.write("Go on");
    await own.sees("Claude's own limit is reached");
    assert.match(await own.text(), /Not sent\. Resets Wed (?:\d+ \w+ )?\d\d:00\. No override\. Estimated, last read \d\d:55/u);
    assert.deepEqual(await own.page.evaluate("[...shell.root().querySelectorAll('.p-buttons button')].map((b) => b.querySelector('b').textContent)"), ["Continue with Antigravity", "Send and wait"]);
  });

  test("a refused override keeps the draft and the buttons, and an ended sign-in leaves Send", async (t) => {
    const s = await open(t, overBudget(blockedBy(), { "override.grant": async () => ({ refused: { code: "provider-limit", message: "The provider's own limit is reached, and no override passes that." } }) }));
    await s.write("Go on");
    await s.press("3%");
    await s.sees("no override passes that");
    assert.equal(await s.draft(), "Go on");
    assert.equal(await s.page.evaluate("shell.control('3%').getAttribute('aria-disabled')"), null);

    let isSignedOut = false;
    const out = await open(t, async ({ action }) => (isSignedOut ? { signedOut: true } : action === "turn.check" ? checked(blockedBy()) : { result: free }));
    await out.write("Go on");
    await out.sees("Send and wait");
    isSignedOut = true;
    await out.press("3%");
    await out.sees("Sign-in ended");
    assert.equal(await out.draft(), "Go on");
    await out.sees("Open settings");
    await out.press("Send");
    await out.until("shell.sent.length === 1");
  });

  test("a grant without an answer is sent again with the same ID, and gives one override and one message", async (t) => {
    let isUp = true;
    const applied = new Set();
    let answerSecond;
    const s = await open(t, async ({ action, payload, calls }) => {
      if (action === "turn.check") return checked(blockedBy());
      if (action === "thread") return { result: free };
      applied.add(payload["change-id"]);
      const n = calls.filter((c) => c.action === action).length;
      if (n === 1 || !isUp) return lost;
      if (n === 2) return new Promise((resolve) => (answerSecond = resolve));
      return granted(payload);
    });
    await s.write("Go on");
    await s.press("3%");
    await s.sees("No answer. Checking…");
    assert.equal(await s.page.evaluate("shell.control('Send and wait').getAttribute('aria-disabled')"), null, "the message can go meanwhile");
    answerSecond(lost);
    await s.sees("Outcome unknown: 3% override.");
    assert.equal(await s.page.evaluate("shell.control('5%').getAttribute('aria-disabled')"), "true", "nothing is given on top of it");
    await s.press("Try again");
    await s.until("shell.sent.length === 1");
    assert.equal(applied.size, 1);
    isUp = false;
  });

  test("a grant without an answer that was made for another draft is only settled, and sends nothing", async (t) => {
    let isUp = false;
    const applied = new Map();
    const s = await open(t, async ({ action, payload }) => {
      if (action === "turn.check") return checked(applied.size > 0 && isUp ? null : blockedBy());
      if (action === "thread") return { result: held };
      if (!isUp) return lost;
      applied.set(payload["change-id"], payload);
      return granted(payload);
    });
    await s.write("The first words");
    // The held thread has a "3%" of its own until the message is checked.
    await s.sees("Not sent");
    await s.press("3%");
    await s.sees("Outcome unknown: 3% override.");
    await s.page.evaluate("document.querySelector('#message').focus()");
    await s.type(" and others");
    await s.until("!shell.text().includes('Not sent')");
    await s.key("Enter", "Enter", "\r");
    await s.sees("Not sent");
    await s.sees("Outcome unknown: 3% override.");
    isUp = true;
    await s.press("Try again");
    await s.sees("Nothing blocks it now");
    assert.equal(applied.size, 1);
    assert.equal((await s.sent()).length, 0, "the press was for the words before");
    assert.equal(await s.draft(), "The first words and others");
    await s.press("Send");
    await s.until("shell.sent.length === 1");
  });

  test("while it is not known whether Broam took a question, its message goes in no other way, and another one does", async (t) => {
    let isUp = true;
    let answerSecond;
    const s = await open(t, async ({ action, calls }) => {
      if (action === "need.ask") return calls.filter((c) => c.action === action).length === 2 ? new Promise((resolve) => (answerSecond = resolve)) : lost;
      if (!isUp) return lost;
      return action === "turn.check" ? checked(blockedBy()) : { result: free };
    });
    await s.write("Go on");
    await s.press("Ask what it needs");
    await s.sees("No answer. Checking…");
    assert.equal(await s.page.evaluate("shell.control('Send and wait').getAttribute('aria-disabled')"), "true");
    await s.press("Send and wait");
    answerSecond(lost);
    await s.sees("Outcome unknown: Ask what it needs.");
    const buttons = () => s.page.evaluate("[...shell.root().querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? b.textContent)");
    assert.deepEqual(await buttons(), ["Back to the message", "Try again"]);
    isUp = false;
    await s.renew();
    await s.sees("Broam can’t be reached");
    assert.deepEqual(await buttons(), ["Back to the message", "Try again"], "also without Broam");
    assert.equal((await s.sent()).length, 0);
    isUp = true;
    await s.press("Back to the message");
    await s.gone();
    assert.equal(await s.draft(), "Go on");
    await s.write("");
    await s.press("Send and wait");
    await s.until("shell.sent.length === 1");
    assert.deepEqual((await s.sent()).map(({ messageId }) => messageId), ["message-2"], "the next message carries no question");
  });

  test("an unanswered question is asked again under the same ID, and then its message goes", async (t) => {
    let isUp = false;
    const s = await open(t, async ({ action }) => (action === "turn.check" ? checked(blockedBy()) : action === "thread" ? { result: free } : isUp ? { result: { "undo-until": null } } : lost));
    await s.write("Go on");
    await s.press("Ask what it needs");
    await s.sees("Outcome unknown: Ask what it needs.");
    isUp = true;
    await s.press("Try again");
    await s.until("shell.sent.length === 1");
    assert.equal(new Set(s.of("need.ask").map((payload) => payload["change-id"])).size, 1);
    assert.equal((await s.sent())[0].messageId, s.of("need.ask")[0]["message-id"]);
  });

  test("a long word in what the agent or Broam says stays inside a narrow message box", async (t) => {
    const word = "PaymentReconciliationWithExternalStatementValidationIntegrationTest";
    const blocked = blockedBy({ ask: null, need: { state: "given", low: 1, high: 2, what: `Add ${word} and run it`, how: "6–9 requests at 0.2%" }, reasons: [{ kind: "budget", text: `${word} has used its 40% of Claude's week`, pool: "claude/7d" }] });
    const s = await open(t, async () => ({ result: makeThreadView({ blocked }) }), { width: 320, query: "limited" });
    await s.sees(word);
    assert.equal(await s.page.evaluate("document.documentElement.scrollWidth"), 320);
  });

  test("Broam stops while the person chooses, and starts again", async (t) => {
    let isUp = true;
    const s = await open(t, async ({ action }) => (!isUp ? lost : action === "turn.check" ? checked(blockedBy()) : { result: free }));
    await s.write("Go on");
    await s.sees("Send and wait");
    isUp = false;
    await s.renew();
    await s.sees("Broam can’t be reached");
    assert.match(await s.text(), /Budgets may not be applied\.Send$/u);
    isUp = true;
    await s.renew();
    await s.sees("Send and wait");
    isUp = false;
    await s.renew();
    await s.press("Send");
    await s.until("shell.sent.length === 1");
  });

  test("a budget that opens while the message waits says so, and the message goes on a press", async (t) => {
    let blocked = blockedBy();
    const s = await open(t, async ({ action }) => (action === "turn.check" ? checked(blocked) : { result: free }));
    await s.write("Go on");
    await s.sees("Send and wait");
    blocked = null;
    await s.renew();
    await s.sees("Nothing blocks it now");
    assert.equal((await s.sent()).length, 0);
    await s.press("Send");
    await s.until("shell.sent.length === 1");
  });

  test("a press that began on one amount never lands on another that a new answer put there", async (t) => {
    let blocked = blockedBy();
    const s = await open(t, async ({ action, payload }) => (action === "turn.check" ? checked(blocked) : action === "thread" ? { result: free } : granted(payload)));
    await s.write("Go on");
    const first = await s.down("1%");
    blocked = blockedBy({ override: { ...held.blocked.override, amounts: [4, 1, 5] } });
    const reads = s.of("turn.check").length;
    await s.renew();
    await s.count("turn.check", reads + 1);
    await s.sees("4%");
    await s.page.mouse("mouseReleased", first.x, first.y);
    await s.until("shell.sent.length === 1");
    assert.equal(s.of("override.grant")[0].amount, 1);

    blocked = blockedBy();
    const other = await open(t, async ({ action }) => (action === "turn.check" ? checked(blocked) : { result: free }));
    await other.write("Go on");
    const move = await other.down("Continue with Antigravity");
    blocked = blockedBy({ "another-provider": { ...held.blocked["another-provider"], "provider-instance": "codex", "provider-name": "Codex", model: "gpt-6.2-sol", "model-name": "GPT-6.2 Sol", pool: { id: "codex/7d", provider: "codex", name: "Codex", "full-name": "Codex" } } });
    await other.renew();
    await other.sees("Continue with Codex");
    await other.page.mouse("mouseReleased", move.x, move.y);
    await wait(150);
    assert.equal((await other.sent()).length, 0);
  });

  test("an answer for a message, a thread or a person that is no longer there changes nothing", async (t) => {
    let release;
    const s = await open(t, async ({ action, payload }) => {
      if (action === "turn.check") return checked(blockedBy());
      if (action === "override.grant") return new Promise((resolve) => (release = () => resolve(granted(payload))));
      return { result: free };
    });
    await s.write("Go on");
    await s.press("3%");
    await s.count("override.grant", 1);
    await s.page.evaluate("document.querySelector('#message').focus()");
    await s.type(" now");
    await s.gone();
    release();
    await wait(200);
    assert.equal((await s.sent()).length, 0, "an edited message is not sent by the press before it");
    assert.equal(await s.draft(), "Go on now");

    let caller = CALLER;
    let answer;
    const two = await open(t, async ({ action, payload }) => {
      if (action === "turn.check") return checked(blockedBy(), { caller });
      if (action === "override.grant") return new Promise((resolve) => (answer = () => resolve(granted(payload))));
      return { result: { ...free, caller } };
    });
    await two.write("Go on");
    await two.press("3%");
    await two.count("override.grant", 1);
    caller = "caller-ben-opaque-key-0002";
    // Any read that names another person ends what was the first one's.
    await two.page.evaluate("shell.anotherCheck()");
    await two.until("shell.control('3%')?.getAttribute('aria-busy') === null && !!shell.control('3%')");
    const first = answer;
    await two.press("1%");
    await two.count("override.grant", 2);
    first();
    await wait(200);
    assert.equal((await two.sent()).length, 0, "the first person's press sends nothing for the second");
    assert.equal(await two.page.evaluate("shell.control('1%').getAttribute('aria-busy')"), "true", "and does not end the second one's press");
    answer();
    await two.until("shell.sent.length === 1");
  });

  test("when the choices go, the ways on in the thread's details are there again, and never twice", async (t) => {
    const s = await open(t, async ({ action }) => (action === "turn.check" ? checked(blockedBy()) : { result: makeThreadView({ state: "blocked", "held-run": null, blocked: blockedBy({ "another-provider": null, ask: null }) }) }), { query: "details" });
    await s.until("shell.details().includes('and the threads it starts')");
    await s.write("Go on");
    await s.sees("Send and wait");
    await s.until("!shell.details().includes('and the threads it starts')");
    assert.ok((await s.page.evaluate("shell.details()")).includes("Next message waits until Wed"));
    await s.press("Back to the message");
    await s.gone();
    await s.until("shell.details().includes('and the threads it starts')");
    assert.equal(await s.draft(), "Go on");
  });

  test("the choices fit a phone, in light and dark, without sideways scrolling", async (t) => {
    for (const [width, theme] of [[320, "light"], [390, "dark"], [900, "light"]]) {
      const s = await open(t, overBudget(blockedBy({ reasons: [...held.blocked.reasons, { kind: "type-cap", text: "Dependency updates have used their 20% of Claude's week", pool: "claude/7d" }] })), { width, query: `theme=${theme}` });
      await s.write("Go on");
      await s.press("Other");
      await s.sees("From the reserve");
      const over = await s.page.evaluate(`[...shell.root().querySelectorAll("*")].filter((el) => { const r = el.getBoundingClientRect(); const box = shell.root().host.getBoundingClientRect(); return r.width > 1 && (r.right > box.right + 1 || r.left < box.left - 1); }).map((el) => el.className || el.tagName)`);
      assert.deepEqual(over, [], `${width}px`);
      assert.equal(await s.page.evaluate("document.documentElement.scrollWidth"), width);
      const small = await s.page.evaluate(`[...shell.root().querySelectorAll("button")].filter((el) => { const r = el.getBoundingClientRect(); return r.width < 24 || r.height < 24; }).map((el) => el.textContent)`);
      assert.deepEqual(small, [], `${width}px`);
    }
  });
});
