#!/usr/bin/env node
import { spawnSync } from "node:child_process";

import { VERSION } from "../version.ts";
import { AGENTS } from "./hook.ts";
import { REMOVE_HELP, runInternalApplyPlan, runRemove, runSetup, SETUP_HELP } from "./setup.ts";

const HELP = `Usage: broam-hook <command> [options]

Commands:
  setup [<Broam's address>]       Join this workspace to Broam and install the hook.
  remove                          Remove Broam's hook, settings and token from this workspace.
  begin ${AGENTS.join("|")}  Ask Broam whether a turn may begin.
  end   ${AGENTS.join("|")}  Ask Broam whether a turn may end.

Example: npx @wyrd-company/broam-hook setup https://broam.example.com

  -h, --help  Show this.
  --version   Show the version.`;

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "--version") {
    console.log(VERSION);
    return 0;
  }
  if (command === undefined || command === "-h" || command === "--help") {
    console.log(HELP);
    return command === undefined ? 2 : 0;
  }
  if (command === "--internal-apply-plan") {
    const planFile = rest[0];
    if (planFile === undefined) return 2;
    return runInternalApplyPlan(planFile);
  }
  if (command === "setup") return runSetup(rest);
  if (command === "remove") return runRemove(rest);
  if (command === "begin" || command === "end") {
    const hookScript = new URL(import.meta.url.endsWith(".mjs") ? "./hook.mjs" : "./main.ts", import.meta.url).pathname;
    const result = spawnSync(process.execPath, [hookScript, command, ...rest], { stdio: "inherit" });
    return result.status ?? 0;
  }
  if (command === "help") {
    if (rest[0] === "setup") return void console.log(SETUP_HELP), 0;
    if (rest[0] === "remove") return void console.log(REMOVE_HELP), 0;
    console.log(HELP);
    return 0;
  }
  console.error(`Unknown command "${command}".\n\n${HELP}`);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
