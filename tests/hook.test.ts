import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, suite, test } from "node:test";

import { apiValidator } from "../src/interface/v0-2/definitions.ts";
import type { TurnRequest } from "../src/interface/v0-2/http-api.generated.ts";

const COMMAND = new URL("./stand-ins/hook.ts", import.meta.url).pathname;
const PROMPT = "Rewrite the checkout, and tell nobody about MOONSHOT";
const CLAUDE = { session_id: "c-1", transcript_path: "/home/ana/.claude/moonshot.jsonl", cwd: "/work/moonshot", hook_event_name: "UserPromptSubmit", prompt: PROMPT };

suite("the hook command", () => {
  let home: string;
  let url: string;
  let asked: { readonly path: string; readonly authorization: string | undefined; readonly body: string; readonly at: number }[];
  let answer: (response: ServerResponse, request: IncomingMessage) => void;
  const server = createServer(async (request, response) => {
    asked.push({ path: request.url!, authorization: request.headers.authorization, body: await text(request), at: Date.now() });
    answer(response, request);
  });
  const saying = (body: unknown, status = 200) => (response: ServerResponse): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "broam-hook-"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    asked = [];
    answer = saying({ action: "begin" });
    configure(`broam-url: ${url}\ntoken: {file: token}\n`);
    writeFileSync(join(home, ".config/broam/token"), "brm_secret\n");
  });
  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
    rmSync(home, { recursive: true, force: true });
  });
  const configure = (settings: string, folder = join(home, ".config/broam")): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "hook.yml"), settings);
  };

  /** Runs the command as a coding agent does. */
  const runOnce = async (given: readonly string[], input: unknown, environment: Record<string, string> = {}): Promise<{ readonly code: number; readonly output: string; readonly said: string; readonly took: number }> => {
    const began = Date.now();
    const child = spawn(process.execPath, [COMMAND, ...given], { env: { PATH: process.env["PATH"], HOME: home, T3CODE_THREAD_ID: "thread-1", ...environment }, stdio: "pipe" });
    child.stdin.on("error", () => undefined).end(typeof input === "string" ? input : JSON.stringify(input));
    const [[code], output, said] = await Promise.all([once(child, "close") as Promise<[number]>, text(child.stdout), text(child.stderr)]);
    return { code, output, said, took: Date.now() - began };
  };
  /** The same, on a machine that can be so busy that the command is not even started in its two seconds. */
  const run = async (...given: Parameters<typeof runOnce>): ReturnType<typeof runOnce> => {
    for (let left = 4; ; left--) {
      const ran = await runOnce(...given);
      if (left === 0 || !/did not answer in time/u.test(ran.said)) return ran;
    }
  };

  test("asks with its token before a turn and at its end, and sends nothing of the prompt", async () => {
    const before = Date.now();
    const begin = await run(["begin", "claude-code"], CLAUDE);
    assert.deepEqual([begin.code, begin.output, begin.said], [0, "", ""]);
    answer = saying({ action: "end" });
    assert.equal((await run(["end", "claude-code"], { ...CLAUDE, hook_event_name: "Stop" })).output, "");
    assert.deepEqual(asked.map(({ path, authorization }) => [path, authorization]), [["/v1/turns", "Bearer brm_secret"], ["/v1/turn-ends", "Bearer brm_secret"]]);

    const question = apiValidator<TurnRequest>("TurnRequest").parse(JSON.parse(asked[0]!.body));
    assert.deepEqual(Object.keys(question).sort(), ["coding-agent", "conversation", "thread", "trial", "waits-for"]);
    assert.ok(asked.every(({ body }) => !/moonshot|checkout/iu.test(body)));
    // It waits two seconds from when it began, and not from when it asked.
    const until = asked[0]!.at + question["waits-for"];
    assert.ok(until >= before + 1990 && until < asked[0]!.at + 2000, `${until - before} ${asked[0]!.at - before}`);
  });

  test("lets the turn go when Broam does not answer in two seconds", async () => {
    answer = () => undefined;
    await Promise.all(([["claude-code", ""], ["codex", ""], ["antigravity", "{}\n"]] as const).map(async ([agent, output]) => {
      const ran = await runOnce(["begin", agent], agent === "antigravity" ? { conversationId: "a", rootConversationId: "a", invocationNum: 0 } : CLAUDE);
      assert.deepEqual([ran.code, ran.output], [0, output]);
      assert.ok(ran.took >= 1900 && ran.took < 3000, `${agent} took ${ran.took} ms`);
      assert.match(ran.said, /did not answer in time/u);
    }));
  });

  test("lets the turn go when anything is wrong, says why, waits out two seconds after sending, and releases early before connecting", async () => {
    const goesOn = async (why: RegExp, input: unknown = CLAUDE, given: readonly string[] = ["begin", "claude-code"], expectWait = false): Promise<void> => {
      const { code, output, said, took } = await run(given, input);
      assert.deepEqual([code, output], [0, ""]);
      assert.match(said, why);
      if (expectWait) assert.ok(took >= 1900 && took < 3500, `${given.join(" ")} (${why}) should wait out 2 s, took ${took} ms`);
      else assert.ok(took < 1500, `${given.join(" ")} (${why}) should release early, took ${took} ms`);
    };
    // Uncertain outcomes after the request went out on a connection wait out the full 2 s for both begin and end.
    answer = saying({ error: { code: "unknown-token", message: "no" } }, 401);
    await goesOn(/status 401/u, CLAUDE, ["begin", "claude-code"], true);
    answer = saying({ error: { code: "bad-gateway", message: "proxy" } }, 502);
    await Promise.all([
      goesOn(/status 502/u, CLAUDE, ["begin", "claude-code"], true),
      goesOn(/status 502/u, { ...CLAUDE, hook_event_name: "Stop" }, ["end", "claude-code"], true),
    ]);
    answer = (response) => void response.writeHead(200).end("not JSON");
    await goesOn(/The answer is not JSON/u, CLAUDE, ["begin", "claude-code"], true);
    answer = saying({});
    await goesOn(/unusable answer/u, CLAUDE, ["begin", "claude-code"], true);
    answer = (response) => void response.destroy();
    await goesOn(/\/v1\/turns does not answer \(UND_ERR_SOCKET\)\./u, CLAUDE, ["begin", "claude-code"], true);

    // Failures before any connection is established release immediately without waiting.
    const closed = createServer();
    closed.listen(0, "127.0.0.1");
    await once(closed, "listening");
    const closedPort = (closed.address() as AddressInfo).port;
    closed.close();
    await once(closed, "close");
    configure(`broam-url: http://127.0.0.1:${closedPort}\ntoken: {file: token}\n`);
    await goesOn(/\/v1\/turns does not answer \(ECONNREFUSED\)\./u, CLAUDE, ["begin", "claude-code"], false);
    configure(`broam-url: ${url}\ntoken: {file: token}\n`);

    await goesOn(/JSON/u, "no input", ["begin", "claude-code"], false);
    configure(`broam-url: ${url}\ntokn: {file: token}\n`);
    await goesOn(/there is no setting "tokn"/u, CLAUDE, ["begin", "claude-code"], false);
    configure("token: {file: token}\n");
    await goesOn(/\.config\/broam\/hook\.yml, broam-url: is missing/u, CLAUDE, ["begin", "claude-code"], false);
    const SECRET = "SECRET_HOOK_MARKER_8812";
    configure(`broam-url: ${url}\ntoken:\n  value: "${SECRET}\n`);
    const leaked = await run(["begin", "claude-code"], CLAUDE);
    assert.deepEqual([leaked.code, leaked.output], [0, ""]);
    assert.ok(!leaked.said.includes(SECRET) && !leaked.output.includes(SECRET), `secret leaked in hook output: ${leaked.said}`);
    assert.match(leaked.said, /hook\.yml.*line \d+/u);

    // A header with such a value fails with a text that has all of it.
    for (const token of [`${SECRET}\nsecond`, `${SECRET} b`, `${SECRET}\u00e9`]) {
      configure(`broam-url: ${url}\ntoken: {value: ${JSON.stringify(token)}}\n`);
      const told = await run(["begin", "claude-code"], CLAUDE);
      assert.deepEqual([told.code, told.output], [0, ""]);
      assert.ok(!told.said.includes(SECRET), `token leaked in hook output: ${told.said}`);
      assert.match(told.said, /hook\.yml, token: this is not a token of Broam's/u);
    }

    const PROMPT_SECRET = "USER_PROMPT_SECRET_9921";
    const badStdin = await run(["begin", "claude-code"], `{"prompt": "${PROMPT_SECRET}`);
    assert.deepEqual([badStdin.code, badStdin.output], [0, ""]);
    assert.ok(!badStdin.said.includes(PROMPT_SECRET), `stdin leaked in hook output: ${badStdin.said}`);
    assert.match(badStdin.said, /stdin is not valid JSON/u);
  });

  test("takes its settings from the file for everyone, the user's folder, a named file or the environment", async () => {
    const other = join(home, "elsewhere");
    configure(`broam-url: ${url}\ntoken: {value: brm_other}\n`, join(other, "broam"));
    // The file for everyone gives what the user's own leaves out.
    configure(`broam-url: ${url}\ntoken: {value: brm_everyone}\n`, join(home, "etc/broam"));
    configure("");
    await run(["begin", "claude-code"], CLAUDE);
    await run(["begin", "claude-code"], CLAUDE, { XDG_CONFIG_HOME: other });
    await run(["begin", "claude-code", "--config", join(other, "broam/hook.yml")], CLAUDE);
    await run(["begin", "claude-code"], CLAUDE, { BROAM_HOOK_TOKEN_VALUE: "brm_named" });
    assert.deepEqual(asked.map(({ authorization }) => authorization), ["Bearer brm_everyone", "Bearer brm_other", "Bearer brm_other", "Bearer brm_named"]);
  });

  test("says how it is used, and never ends as Claude Code takes for a refused prompt", async () => {
    assert.match((await run(["--help"], "")).output, /Usage: broam-hook/u);
    const { code, output, said } = await run(["begin", "gemini"], CLAUDE);
    assert.deepEqual([code, output], [1, ""]);
    assert.match(said, /Usage/u);
  });
});
