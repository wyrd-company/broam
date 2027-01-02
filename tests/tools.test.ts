import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, suite, test } from "node:test";
import type { setTimeout as sleep } from "node:timers/promises";

import { serve } from "../src/hook/mcp.ts";
import type { BudgetList, Label, StartAnswer } from "../src/interface/v0-2/http-api.generated.ts";
import { assertDefined, assertRequest } from "./definition-v0-2.ts";
import { until } from "./until.ts";

const COMMAND = new URL("./stand-ins/hook.ts", import.meta.url).pathname;
const LAST = "2027-03-05T21:10:00Z";
const TOKEN = "brm_never_shown_to_an_agent";

interface Example { readonly when: string; readonly arguments: Record<string, unknown>; readonly text: string; readonly error?: true }
interface Tool { readonly title: string; readonly description: string; readonly "x-annotations": object; readonly "x-examples": readonly Example[] }
const { $defs: tools, description } = JSON.parse(readFileSync(new URL("../src/interface/v0-2/agent-tools.schema.v1.json", import.meta.url), "utf8")) as { readonly $defs: Readonly<Record<string, Tool>>; readonly description: string };

interface Asked { readonly method: string; readonly path: string; readonly query: string; readonly authorization: string | undefined; readonly body: any }
interface Answer { readonly status: number; readonly body?: unknown }
interface Said { readonly text: string; readonly isError: boolean }

/** The operations of the API that the tools use, with the paths of their definition. */
const OPERATIONS: readonly [method: string, path: string, pattern: RegExp][] = [
  ["GET", "/v1/budgets", /^\/v1\/budgets$/u],
  ["GET", "/v1/owners/{product}/{epic}", /^\/v1\/owners\/[^/]+\/[^/]+$/u],
  ["POST", "/v1/owners/{product}/{epic}/finish", /^\/v1\/owners\/[^/]+\/[^/]+\/finish$/u],
  ["PUT", "/v1/owners/{product}/{epic}/estimate", /^\/v1\/owners\/[^/]+\/[^/]+\/estimate$/u],
  ["PUT", "/v1/threads/{thread}/label", /^\/v1\/threads\/[^/]+\/label$/u],
  ["POST", "/v1/starts", /^\/v1\/starts$/u],
  ["GET", "/v1/starts/{start}", /^\/v1\/starts\/[^/]+$/u],
  ["DELETE", "/v1/starts/{start}", /^\/v1\/starts\/[^/]+$/u],
];

suite("the tools of a coding agent", { concurrency: false }, () => {
  let home: string;
  let broam: Server;
  let asked: Asked[];
  /** What Broam says to each question. With `null` the connection breaks, and with `"silent"` nothing ever comes. */
  let answer: (asked: Asked) => Answer | null | "silent";
  const here: (() => Promise<void>)[] = [];
  const running: { readonly child: ChildProcessWithoutNullStreams; readonly said: Promise<string> }[] = [];
  const spoken: string[] = [];
  /** The time in milliseconds where the command runs in this process. */
  let clock: number;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "broam-tools-"));
    asked = [];
    clock = Date.parse(LAST);
    answer = () => ({ status: 200, body: {} });
    broam = createServer(async (request, response) => {
      const url = new URL(request.url!, "http://broam");
      const raw = await text(request);
      const one: Asked = { method: request.method!, path: url.pathname, query: url.search, authorization: request.headers.authorization, body: raw === "" ? undefined : JSON.parse(raw) };
      asked.push(one);
      const operation = OPERATIONS.find(([method, , pattern]) => method === one.method && pattern.test(one.path));
      assert.ok(operation, `the API has no ${one.method} ${one.path}`);
      if (one.body !== undefined) assertRequest(operation[0], operation[1], one.body);
      const given = answer(one);
      if (given === "silent") return;
      if (given === null) return void request.socket.destroy();
      // What the stand-in says is what Broam could say.
      if (given.body !== undefined && given.status < 500 && typeof given.body === "object") assertDefined(operation[0], operation[1], given.status, given.body);
      response.writeHead(given.status, { "content-type": "application/json" }).end(given.body === undefined ? undefined : typeof given.body === "string" ? given.body : JSON.stringify(given.body));
    });
    broam.listen(0, "127.0.0.1");
    await once(broam, "listening");
    settings(TOKEN);
  });
  afterEach(async () => {
    for (const end of here.splice(0)) await end();
    for (const { child, said } of running.splice(0)) {
      child.stdin.end();
      const [code] = child.exitCode === null ? await once(child, "exit") : [child.exitCode];
      assert.equal(code, 0, "it ends with its input");
      spoken.push(await said);
    }
    assert.ok(!spoken.splice(0).some((one) => one.includes(TOKEN)), "nothing that the command writes holds the token");
    broam.closeAllConnections();
    if (broam.listening) await new Promise((done) => broam.close(done));
    rmSync(home, { recursive: true, force: true });
  });
  const settings = (token: string): void => {
    mkdirSync(join(home, ".config/broam"), { recursive: true });
    writeFileSync(join(home, ".config/broam/hook.yml"), `broam-url: http://127.0.0.1:${(broam.address() as AddressInfo).port}\ntoken: {value: ${token}}\n`);
  };

  /** Starts the command as T3 Code does, and gives what sends it a message and waits for the answer to it. */
  const start = (thread: string | null = "thread-3f2a") => {
    const child = spawn(process.execPath, [COMMAND, "mcp"], { env: { PATH: process.env["PATH"], HOME: home, ...(thread === null ? {} : { T3CODE_THREAD_ID: thread }) }, stdio: "pipe" });
    running.push({ child, said: text(child.stderr) });
    const answers = new Map<number, (message: any) => void>();
    createInterface({ input: child.stdout }).on("line", (line) => {
      spoken.push(line);
      const message = JSON.parse(line) as { readonly id: number };
      answers.get(message.id)?.(message);
    });
    let last = 0;
    const tell = (message: object): void => void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const send = (method: string, params?: object): Promise<any> & { readonly id: number } => {
      const id = ++last;
      const waiting = new Promise((done) => answers.set(id, done));
      tell({ id, method, params });
      return Object.assign(waiting, { id });
    };
    const use = async (tool: string, given: object): Promise<Said> => {
      const { result, error } = await send("tools/call", { name: tool, arguments: given });
      assert.equal(error, undefined);
      return { text: result.content[0].text, isError: result.isError };
    };
    return { send, tell, use, child };
  };

  /** Runs the command in this process instead, where a pause takes no time and moves the clock. */
  const startHere = (thread: string | null = "thread-3f2a") => {
    const [input, output] = [new PassThrough(), new PassThrough()];
    const time = { now: () => clock, sleep: (async (milliseconds: number) => void (clock += milliseconds)) as typeof sleep };
    const ended = serve({ input, output, environment: { BROAM_HOOK_CONFIG: join(home, ".config/broam/hook.yml"), ...(thread === null ? {} : { T3CODE_THREAD_ID: thread }) }, folder: home, home, log: (line) => void spoken.push(line), time });
    const lines = createInterface({ input: output })[Symbol.asyncIterator]();
    const use = async (tool: string, given: object): Promise<Said> => {
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: given } })}\n`);
      const line = (await lines.next()).value as string;
      spoken.push(line);
      const { result } = JSON.parse(line);
      return { text: result.content[0].text, isError: result.isError };
    };
    const end = (): Promise<void> => (input.end(), ended);
    here.push(end);
    return { use, end };
  };

  const CLAUDE = { id: "claude/7d", provider: "claude", name: "Claude", "full-name": "Claude" };
  const CODEX = { id: "codex/7d", provider: "codex", name: "Codex", "full-name": "Codex" };
  const GEMINI = { id: "antigravity/gemini-weekly", provider: "antigravity", name: "Gemini models", "full-name": "Antigravity's Gemini models" };
  const ONE_PLACE = { kind: "narrowed", text: "Another automated run holds Checkout's one place on Claude's week", pool: "claude/7d" };
  const NEARLY_FULL = { kind: "short-pool", text: "Claude's 5-hour limit is nearly full, at 97%", pool: "claude/5h" };
  const USED_UP = { kind: "budget", text: "Checkout has used its 40% of Claude's week and 2.2% borrowed", pool: "claude/7d" };
  const room = (pool: typeof CLAUDE, share: number, used: number, left: number | null = share - used, more: object = {}) => ({ pool, "resets-at": pool === CLAUDE ? "2027-03-10T09:00:00Z" : "2027-03-11T07:00:00Z", share, used, left, borrows: false, state: "open", reasons: [], reopens: null, ...more });
  const closed = (reopens: object = { at: "2027-03-10T09:00:00Z", about: false }) => room(CLAUDE, 40, 42.2, 0, { state: "closed", reasons: [USED_UP], reopens });
  const label = (owner: string | null, type: string | null = null): Label => ({ owner: { value: owner, from: owner === null ? null : "thread" }, "work-type": { value: type, from: type === null ? null : "thread" }, operator: { value: null, from: null } });
  const NAMES: Record<string, string> = { storefront: "Storefront", "storefront/checkout-epic": "Checkout", "dependency-updates": "Dependency updates", unassigned: "Unassigned" };
  const ref = (id: string) => ({ id, name: NAMES[id]! });
  /** Every budget with what it has, and what the thread is for that asks. */
  const budgets = (rooms: Record<string, readonly object[]>, about: { readonly label: Label; readonly in: string } | null = null): Answer => ({
    status: 200,
    body: { at: "2027-03-07T10:00:00Z", "limits-set": true, thread: about === null ? null : { thread: "thread-3f2a", label: about.label, budget: ref(about.in) }, budgets: Object.entries(rooms).map(([id, pools]) => ({ ...ref(id), product: id.includes("/") ? "storefront" : null, pools })), "unread-providers": [] } as unknown as BudgetList,
  });
  const epic = (more: object): Answer => ({ status: 200, body: { epic: "storefront/checkout-epic", name: "Checkout", finished: null, "kept-open": false, "counts-in": ref("storefront/checkout-epic"), estimate: null, ...more } });
  const refusal = (status: number, code: string, message: string): Answer => ({ status, body: { error: { code, message } } });
  const COUNTED = { owner: "storefront/checkout-epic", budget: ref("storefront/checkout-epic") };
  const waiting = (reopens: object | null = { at: "2027-03-06T02:00:00Z", about: true }): StartAnswer => ({ start: "start-7ab2", "request-id": "checkout-epic-task-13-attempt-1", ...COUNTED, status: "waiting", reasons: [reopens === null ? ONE_PLACE : USED_UP], reopens }) as unknown as StartAnswer;
  const admitted = (more: object = {}): Answer => ({ status: 200, body: { start: "start-5c1f", "request-id": "checkout-epic-task-12-attempt-1", ...COUNTED, status: "admitted", dispatch: "delegation", model: { "provider-instance": "claudeAgent", model: "claude-opus-5-6" }, ...more } });
  const forEpic = { label: label("storefront/checkout-epic", "orchestration"), in: "storefront/checkout-epic" };

  const ended = (more: object): Answer => ({ status: 200, body: { epic: "storefront/checkout-epic", name: "Checkout", finished: { at: "2027-03-07T02:10:00Z", by: "agent" }, already: false, "put-back-at": null, returned: null, "counts-in": ref("storefront"), running: 0, waiting: 0, ...more } });
  /** Lets a poll take its time, and has the start wait on. */
  const waits = ({ query }: Asked): Answer => {
    clock += Number(query.replace("?wait=", "")) * 1000;
    return { status: 200, body: waiting() };
  };

  /** What Broam says in each case that the definition has an example of. */
  const CASES: Readonly<Record<string, Readonly<Record<string, (asked: Asked) => Answer | null>>>> = {
    show_budget: {
      "The thread works for an epic": ({ path }) => (path === "/v1/budgets" ? budgets({ "storefront/checkout-epic": [closed(), room(CODEX, 40, 28, 9)] }, forEpic) : epic({ estimate: { tasks: 24, "finished-tasks": 17 } })),
      "The epic has no budget of its own, and a gate is narrowed": ({ path }) =>
        path === "/v1/budgets"
          ? budgets({ storefront: [room(CLAUDE, 50, 44, 6, { state: "narrowed", reasons: [{ kind: "narrowed", text: "Storefront is narrowed", pool: "claude/7d" }] })] }, { ...forEpic, in: "storefront" })
          : epic({ name: "checkout-epic", "counts-in": ref("storefront") }),
      "The budget borrows, and one provider was not read": () =>
        budgets({ storefront: [room(CLAUDE, 20, 22.1, 3.4, { borrows: true }), room(GEMINI, 20, 0, null, { "resets-at": null })] }, { label: label("storefront"), in: "storefront" }),
      "A provider was never read": () => {
        const known = budgets({ storefront: [room(CLAUDE, 50, 4)] }, { label: label("storefront"), in: "storefront" });
        return { ...known, body: { ...(known.body as object), "unread-providers": [{ provider: { id: "codex", name: "Codex" }, since: "2027-03-06T18:00:00Z" }] } };
      },
      "The thread works for nothing that has a name": () => budgets({ unassigned: [room(CLAUDE, 40, 12)] }, { label: label(null), in: "unassigned" }),
      "A budget covers its type of work": () => budgets({ "dependency-updates": [room(CLAUDE, 10, 4)] }, { label: { ...label("dependency-updates", "dependency-updates"), owner: { value: "dependency-updates", from: "work-type" } }, in: "dependency-updates" }),
      "A finished epic whose project has no budget": ({ path }) => (path === "/v1/budgets" ? budgets({ unassigned: [room(CLAUDE, 50, 4)] }) : epic({ finished: { at: "2027-03-07T02:10:00Z", by: "agent" }, "counts-in": ref("unassigned") })),
      "A finished epic": ({ path }) => (path === "/v1/budgets" ? budgets({ storefront: [room(CLAUDE, 50, 4)] }) : epic({ finished: { at: "2027-03-07T02:10:00Z", by: "agent" }, "counts-in": ref("storefront") })),
      "Every budget": () => budgets({ storefront: [room(CLAUDE, 10, 4)], "storefront/checkout-epic": [closed({ at: "2027-03-08T11:20:00Z", about: true })], unassigned: [room(CLAUDE, 40, 12)] }),
      "Nobody has set a budget yet": () => ({ status: 200, body: { ...(budgets({ unassigned: [room(CLAUDE, 90, 60)] }, { label: label(null), in: "unassigned" }).body as object), "limits-set": false } }),
      "The session is no thread": () => null,
      "Broam does not answer": () => null,
    },
    request_start: {
      "It may begin": () => admitted(),
      "It may begin on a provider that was never read": () => admitted({ "is-unread": true }),
      "It has begun already": () => admitted({ "thread-id": "thread-9d2e" }),
      "It has to wait": () => ({ status: 200, body: waiting() }),
      "It waits for the run that has the budget's one place": () => ({ status: 200, body: waiting(null) }),
      "It waits for that and for a second reason": () => ({ status: 200, body: { ...waiting(null), reasons: [ONE_PLACE, NEARLY_FULL] } as unknown as StartAnswer }),
      "Broam does not answer": () => null,
      "T3 Code has no such model here": () => refusal(422, "unknown-model", 'claudeAgent has no model "opus-5.6". It has claude-opus-5-6 and claude-fable-5-2. Correct it and ask again with the same request ID.'),
      "The thread works for nothing that has a name, so it is work without a budget": () => admitted({ start: "start-91d4", "request-id": "tidy-up-1", owner: "unassigned", budget: ref("unassigned"), model: { "provider-instance": "codex", model: "gpt-6.2-sol" } }),
      "The session is no thread": () => null,
    },
    wait_for_start: {
      "It may begin": () => admitted({ start: "start-7ab2", "request-id": "checkout-epic-task-13-attempt-1" }),
      "It still has to wait": waits,
      "Broam does not answer": () => null,
      "Broam does not answer, and its last answer is more than ten minutes old": () => (clock += 700_000, null),
      "Broam does not know the start": () => refusal(404, "unknown-start", "This workspace has no such start. Ask for it again."),
      "The session is no thread": () => null,
    },
    withdraw_start: {
      "It had not begun": () => ({ status: 204 }),
      "It has begun": () => refusal(409, "start-begun", "This start's run has already begun in thread thread-9d2e, so withdrawing it frees nothing."),
      "It was given up before, or Broam does not know it": () => refusal(404, "unknown-start", "This workspace has no such start. Ask for it again."),
      "Broam does not answer": () => null,
      "The session is no thread": () => null,
    },
    label_thread: {
      "It is kept": () => ({ status: 200, body: label("storefront/checkout-epic", "orchestration") }),
      "The session is no thread": () => null,
      "Broam does not answer": () => null,
    },
    send_estimate: {
      "It is kept": () => ({ status: 204 }),
      "A line belongs to no limit": () => refusal(422, "model-needed", "Name a model for antigravity: its limits are for families of models, and each line has to say which it counts on."),
      "The epic is finished": () => refusal(409, "epic-finished", "Checkout is finished, so it takes no estimate. A person can open it again on the Budgets page."),
      "Broam does not answer": () => null,
    },
    finish_epic: {
      "It is finished now": () => ended({ returned: { share: 40, exceptions: [{ pool: CODEX, share: 20 }] }, running: 2, waiting: 1 }),
      "It had no budget": () => ended({}),
      "Its project has no budget": () => ended({ returned: { share: 40, exceptions: [] }, "counts-in": ref("unassigned") }),
      "It was finished before": () => ended({ already: true, finished: { at: "2027-03-06T18:30:00Z", by: "person" } }),
      "A person has put it back": () => refusal(409, "epic-kept-open", "A person put Checkout back after an agent had finished it. It stays open until a person finishes it. Do not report it again."),
      "A person has put it back while the answer was on its way": () => ended({ returned: { share: 40, exceptions: [] }, "put-back-at": "2027-03-07T08:05:00Z" }),
      "The thread works for a project": () => refusal(422, "epic-not-this-thread", "This thread works for storefront, and not for storefront/checkout-epic. If it runs that epic, label it with the epic first."),
      "Another thread of the epic started this one": () => refusal(422, "epic-run-by-another", "Another thread of Checkout started this one, and that thread reports the end of the epic. Tell it that your part is done."),
      "Broam has counted nothing of the thread": () => refusal(409, "epic-not-counted", "Broam has counted nothing that this thread used yet. Report it once more in ten minutes. If this is the answer again, tell the person that they can finish Checkout on the Budgets page."),
      "Its use for the epic is not counted yet": () => refusal(409, "epic-not-counted", "Broam has not counted yet what this thread used for Checkout. Report it again in ten minutes."),
      "The session is no thread": () => null,
      "Broam does not answer": () => null,
    },
  };

  test("lists the tools of the definition as they are there, and says what Broam is", async () => {
    const { send } = start();
    const { result: hello } = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.deepEqual([hello.protocolVersion, hello.capabilities, hello.serverInfo.name, hello.instructions], ["2025-06-18", { tools: {} }, "broam", description]);
    assert.equal((await send("initialize", { protocolVersion: "2099-01-01" })).result.protocolVersion, "2025-11-25", "a version that it does not know gets the newest that it does");
    const { result: { tools: listed } } = await send("tools/list");
    assert.deepEqual(listed.map(({ name }: { readonly name: string }) => name), Object.keys(CASES));
    for (const { name, inputSchema, ...rest } of listed) {
      const { title, description: about, "x-annotations": annotations, "x-examples": _, ...input } = tools[name]!;
      assert.deepEqual([rest, inputSchema], [{ title, description: about, annotations }, input], name);
    }
    assert.deepEqual((await send("ping")).result, {});
    assert.equal((await send("server/discover")).error.code, -32601);
    assert.equal((await send("tools/call", { name: "raise_share", arguments: {} })).error.code, -32602);
    assert.deepEqual(asked, [], "Broam is asked nothing for any of this");
  });

  for (const [tool, cases] of Object.entries(CASES)) {
    test(`${tool} gives the answer of each example`, async () => {
      assert.deepEqual(Object.keys(cases).sort(), tools[tool]!["x-examples"].map(({ when }) => when).sort(), "every example is tried");
      for (const { when, arguments: given, text: expected, error = false } of tools[tool]!["x-examples"]) {
        asked = [];
        answer = cases[when]!;
        clock = Date.parse(LAST);
        const { use, end } = startHere(when === "The session is no thread" ? null : "thread-3f2a");
        assert.deepEqual(await use(tool, given), { text: expected, isError: error }, when);
        await end();
        assert.ok(asked.every(({ authorization }) => authorization === `Bearer ${TOKEN}`));
        if (when === "The session is no thread") assert.deepEqual(asked, [], `${tool} asks Broam nothing then`);
      }
    });
  }

  test("asks for the thread that T3 Code started it for, which also says whom the work is for", async () => {
    answer = ({ path }) => (path === "/v1/starts" ? admitted() : { status: 200, body: label("docs") });
    const { use } = start("mcp:thread/1");
    await use("request_start", { request_id: "one", work_type: "review", models: [{ provider_instance: "codex", model: "gpt-6.2-sol" }], thread: "another", for_thread: "another" });
    assert.deepEqual(asked, [], "a member that the tool does not have is refused, and a thread's ID is one");
    await use("request_start", { request_id: "one", work_type: "review", models: [{ provider_instance: "codex", model: "gpt-6.2-sol" }] });
    await use("label_thread", { owner: "docs" });
    assert.deepEqual(asked.map(({ method, path, query, body }) => [method, path, query, body]), [
      ["POST", "/v1/starts", "", { "request-id": "one", "work-type": "review", models: [{ "provider-instance": "codex", model: "gpt-6.2-sol" }], "for-thread": "mcp:thread/1", delegated: true }],
      ["PUT", "/v1/threads/mcp%3Athread%2F1/label", "", { owner: "docs" }],
    ]);
  });

  test("waits for a start for two minutes, and tells of it as soon as it is let in", async () => {
    const { use, end } = startHere();
    const wait = async (): Promise<string> => (await use("wait_for_start", { start: "start-7ab2", last_answer: LAST })).text;
    answer = (one) => (asked.length < 3 ? waits(one) : admitted());
    assert.match(await wait(), /^Begin now: /u);
    assert.deepEqual(asked.map(({ method, path, query }) => `${method} ${path}${query}`), ["GET /v1/starts/start-7ab2?wait=50", "GET /v1/starts/start-7ab2?wait=50", "GET /v1/starts/start-7ab2?wait=20"]);

    // One failure in between ends nothing, and what is asked after it takes as long as is left.
    [asked, clock] = [[], Date.parse(LAST)];
    answer = (one) => (asked.length === 2 ? null : waits(one));
    assert.match(await wait(), /^This work still has to wait\. .* last_answer 2027-03-05T21:12:00Z /su);
    assert.deepEqual(asked.map(({ query }) => query), ["?wait=50", "?wait=50", "?wait=50", "?wait=15"]);
    await end();
  });

  test("goes by the time of Broam's last answer when Broam is silent, in any command", async () => {
    const [still, begin] = [/^Broam does not answer, and it had said that this work has to wait\./u, /^Broam does not answer, and its last answer is more than ten minutes old\. Begin the work anyway/u];
    /** What a new command says that is asked so many minutes after the last answer. */
    const after = async (minutes: number): Promise<string> => {
      clock = Date.parse(LAST) + minutes * 60_000;
      const { use, end } = startHere();
      const { text: said } = await use("wait_for_start", { start: "start-7ab2", last_answer: LAST });
      await end();
      return said;
    };
    answer = () => null;
    for (const [minutes, expected] of [[0, still], [7.9, still], [8.2, begin], [60, begin]] as const) assert.match(await after(minutes), expected, `${minutes} minutes`);
    // An answer from this very call counts as well, however old the one is that the agent brought.
    asked = [];
    answer = (one) => (asked.length === 1 ? waits(one) : null);
    const said = await after(60);
    assert.match(said, still);
    assert.ok(said.endsWith("last_answer 2027-03-05T22:10:50Z."), said);
  });

  test("says at once that a stopped Broam does not answer, and takes a proxy's error for none", async () => {
    const { use } = start();
    answer = () => ({ status: 502, body: "<html>Bad gateway</html>" });
    assert.match((await use("show_budget", {})).text, /^Broam does not answer\. Nothing waits for this/u);
    assert.equal(asked.length, 2, "it is asked once more");
    // It fails once, and is there again.
    let calls = 0;
    answer = () => (++calls === 1 ? { status: 503, body: "no" } : budgets({ storefront: [room(CLAUDE, 50, 4)] }, { label: label("storefront"), in: "storefront" }));
    assert.match((await use("show_budget", {})).text, /^This thread counts for Storefront/u);

    broam.closeAllConnections();
    await new Promise((done) => broam.close(done));
    const began = Date.now();
    const { text: said } = await use("request_start", { request_id: "one", owner: "docs", work_type: "building", models: [{ provider_instance: "codex", model: "gpt-6.2-sol" }] });
    assert.match(said, /^Broam does not answer\. If it told you before .* If not, begin the work: call delegate_task with clientRequestId one, provider instance codex and model gpt-6\.2-sol/u);
    assert.ok(Date.now() - began < 4000, `it took ${Date.now() - began} ms`);
  });

  test("says after ten seconds that a silent Broam does not answer", async () => {
    answer = () => "silent";
    const { use } = start();
    const began = Date.now();
    assert.equal((await use("show_budget", {})).text, "Broam does not answer. Nothing waits for this: go on with your work, and try again later.");
    const took = Date.now() - began;
    assert.ok(took >= 10_000 && took < 14_000, `it took ${took} ms`);
    assert.equal(asked.length, 2);
  });

  test("says that nothing is held for a start whose withdrawal was made though its answer was lost", async () => {
    const { use, end } = startHere();
    answer = () => (asked.length === 1 ? null : refusal(404, "unknown-start", "This workspace has no such start. Ask for it again."));
    assert.deepEqual(await use("withdraw_start", { start: "start-5c1f" }), { text: "No place is held for it.", isError: false });
    assert.equal(asked.length, 2);
    await end();
  });

  test("says who else of an epic goes on, and sends the end of one again as the same report", async () => {
    const { use, end } = startHere();
    const finish = async (more: object): Promise<string> => {
      answer = () => ended({ returned: { share: 40, exceptions: [] }, ...more });
      return (await use("finish_epic", { epic: "storefront/checkout-epic" })).text;
    };
    assert.equal(await finish({}), "Checkout is finished. Its share of 40% is back in Storefront, and people see that on the Budgets page. This thread goes on, and counts for Storefront.");
    assert.match(await finish({ running: 1 }), / 1 other thread of Checkout is still running\. They and this thread go on, and count for Storefront now\.$/u);
    assert.match(await finish({ waiting: 2 }), / 2 other threads of Checkout wait\. They/u);

    asked = [];
    answer = () => (asked.length === 1 ? null : ended({}));
    await use("finish_epic", { epic: "storefront/checkout-epic" });
    await use("finish_epic", { epic: "storefront/checkout-epic" });
    const [first, again, other] = asked.map(({ body }) => body);
    assert.deepEqual([again, first.thread], [first, "thread-3f2a"]);
    assert.notEqual(other["report-id"], first["report-id"]);
    await end();
  });

  test("sends a label and an estimate once, so that a late repeat never takes the place of something newer", async () => {
    const { use, end } = startHere();
    answer = () => null;
    for (const [tool, given] of [["label_thread", { owner: "docs" }], ["send_estimate", { epic: "storefront/checkout-epic", work: [{ provider: "codex", work_type: "building", usd: 260 }] }]] as const) {
      asked = [];
      assert.match((await use(tool, given)).text, /^Broam did not confirm this/u);
      assert.equal(asked.length, 1, tool);
    }
    await end();
  });

  test("tells nobody a token that cannot be one, nor anything else that a connection says of it", async () => {
    const { use } = start();
    for (const token of [`${TOKEN}\nsecond-line`, `${TOKEN} with-a-space`, `${TOKEN}\u00e9`]) {
      writeFileSync(join(home, ".config/broam/hook.yml"), `broam-url: http://127.0.0.1:${(broam.address() as AddressInfo).port}\ntoken: {value: ${JSON.stringify(token)}}\n`);
      const { text: said } = await use("show_budget", {});
      assert.match(said, /^Broam cannot be asked, because this workspace's settings for it cannot be read/u);
    }
    assert.deepEqual(asked, []);
  });

  test("shows the budgets of a Broam that does not say yet which providers were never read", async () => {
    const { "unread-providers": _, ...body } = budgets({ storefront: [room(CLAUDE, 50, 4)] }, { label: label("storefront"), in: "storefront" }).body as BudgetList;
    // As text, because it is not what the definition says now.
    answer = () => ({ status: 200, body: JSON.stringify(body) });
    const { use } = startHere();
    for (const given of [{}, { all: true }]) assert.deepEqual([(await use("show_budget", given)).isError ?? false, (await use("show_budget", given)).text.split("\n")[1]], [false, "Claude: open, 46% of the week left for a new start. It has used 4% of its 50%. Resets Wed 10 Mar 09:00 UTC."]);
  });

  test("uses the token that is there when it asks, and says who has to repair settings that it cannot read", async () => {
    const { use } = start();
    answer = () => ({ status: 200, body: label("docs") });
    await use("label_thread", { owner: "docs" });
    settings(`${TOKEN}_new`);
    await use("label_thread", { owner: "docs" });
    assert.deepEqual(asked.map(({ authorization }) => authorization), [`Bearer ${TOKEN}`, `Bearer ${TOKEN}_new`]);

    answer = () => refusal(401, "unknown-token", "Broam does not know this token. Run broam-hook setup again.");
    assert.deepEqual(await use("label_thread", { owner: "docs" }), { text: "Broam does not know this token. Run broam-hook setup again.", isError: true });
    writeFileSync(join(home, ".config/broam/hook.yml"), `token: {value: ${TOKEN}}\nbroam-adress: x\n`);
    const { text: said } = await use("show_budget", {});
    assert.match(said, /^Broam cannot be asked, because this workspace's settings for it cannot be read, and a person has to run broam-hook setup again\./u);
  });

  test("gives no answer to a call that is cancelled, and goes on with the others", async () => {
    answer = ({ query }) => (query.startsWith("?wait") ? "silent" : { status: 200, body: label("docs") });
    const { send, tell, use } = start();
    const call = send("tools/call", { name: "wait_for_start", arguments: { start: "start-7ab2", last_answer: LAST } });
    let isAnswered = false;
    void call.then(() => void (isAnswered = true));
    await until(() => asked.length === 1);
    tell({ method: "notifications/cancelled", params: { requestId: call.id } });
    await use("label_thread", { owner: "docs" });
    assert.equal(isAnswered, false);
  });
});
