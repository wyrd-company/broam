#!/usr/bin/env node
import { homedir } from "node:os";
import { text } from "node:stream/consumers";

import { trust } from "../configuration/authorities.ts";
import { loadHook } from "../configuration/hook.ts";
import { readSecret } from "../configuration/secrets.ts";
import type { CodingAgent } from "../interface/http-api.generated.ts";
import { VERSION } from "../version.ts";
import { AGENTS, goesOn, printed, questionOf, WAITS, type Moment } from "./hook.ts";

const HELP = `Usage: broam-hook begin|end ${AGENTS.join("|")} [options]

Asks Broam whether a turn may begin or end. A coding agent runs it as its hook and gives it what it knows of the turn on standard input. Without an answer in ${WAITS / 1000} seconds the turn goes ahead.

Example: broam-hook begin claude-code

  -c, --config <file>  The configuration file, in place of /etc/broam/hook.yml and ~/.config/broam/hook.yml.
  -h, --help           Show this.
  --version            Show the version.`;

/** How long it still waits, in milliseconds, from when the process began and whatever the clock says. */
const left = (): number => Math.max(0, WAITS - performance.now());
const PATHS: Record<Moment, string> = { begin: "v1/turns", end: "v1/turn-ends" };

const redactAddress = (raw: string): string => {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "[invalid address]";
  }
};

async function ask(moment: Moment, agent: CodingAgent, given: readonly string[]): Promise<string> {
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(await text(process.stdin)) as Record<string, unknown>;
  } catch {
    throw new Error("stdin is not valid JSON.");
  }
  const environment = process.env;
  const question = questionOf(moment, agent, input, environment);
  if (question === null) return goesOn(agent);
  const { value: settings, originOf } = loadHook({ arguments: given, environment, folder: process.cwd(), home: homedir() });
  if (settings["ca-file"] !== undefined) trust(settings["ca-file"], originOf(["ca-file"]).name);
  const token = await readSecret(settings.token, settings.vault, originOf(["token"]).folder);
  const address = `${settings["broam-url"].replace(/\/+$/u, "")}/${PATHS[moment]}`;
  // It is made once the connection is there, so that what is left of the wait is counted at the moment it is sent.
  const body = (async function* () {
    yield Buffer.from(JSON.stringify({ ...question, "waits-for": Math.floor(left()) }));
  })();
  const answer = await fetch(address, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body, duplex: "half", redirect: "error" });
  if (answer.status !== 200) throw new Error(`${redactAddress(address)} answered with status ${answer.status}.`);
  return printed(moment, agent, await answer.json());
}

function main([moment, agent, ...given]: readonly string[]): void {
  if (moment === "--version") return console.log(VERSION);
  if (moment === undefined || ["-h", "--help"].includes(moment)) return console.log(HELP);
  if ((moment !== "begin" && moment !== "end") || !AGENTS.some((one) => one === agent)) {
    // Never 2, with which Claude Code would drop the person's prompt.
    process.exitCode = 1;
    return console.error(HELP);
  }
  void run(moment, agent as CodingAgent, given);
}

/** Prints what the coding agent has to do, in time, and ends, also when something that was asked still goes on. */
async function run(moment: Moment, agent: CodingAgent, given: readonly string[]): Promise<void> {
  const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Broam did not answer in time.")), left()));
  const output = await Promise.race([ask(moment, agent, given), late]).catch((error: unknown) => {
    console.error(`broam-hook: the turn goes ahead without Broam. ${whyOf(error)}`);
    return goesOn(agent);
  });
  process.stdout.write(output === "" ? "" : `${output}\n`, () => process.exit(0));
}

const whyOf = (error: unknown): string => (error instanceof Error ? (error.cause === undefined ? error.message : `${error.message}: ${whyOf(error.cause)}`) : String(error));

main(process.argv.slice(2));
