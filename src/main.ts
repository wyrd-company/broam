#!/usr/bin/env node
import { homedir } from "node:os";
import { styleText } from "node:util";

import { ConfigurationError } from "./configuration/configuration.ts";
import { loadService, SERVICE } from "./configuration/service.ts";
import { described, settingsOf } from "./configuration/settings.ts";
import { Service, VERSION } from "./service.ts";

const firstSentence = (text = ""): string => text.split(/(?<=\.)\s/u)[0]!;

function help(): string {
  const options = settingsOf(SERVICE.schema, SERVICE.prefix).flatMap(({ path, flag }) => (flag === null ? [] : [[`--${flag} <value>`, firstSentence(described(SERVICE.schema, path).description)] as const]));
  const all = [["-c, --config <file>", `The configuration file. Without it, ${SERVICE.file}.`], ["-h, --help", "Show this."], ["--version", "Show the version."], ...options] as const;
  const width = Math.max(...all.map(([name]) => name.length));
  return [
    "Usage: broam serve [options]",
    "",
    "Divides each AI provider's week between budgets, and shows where it goes.",
    "",
    "Example: broam serve --config ./config.yml",
    "",
    "Every option can also be set in the file, or as an environment variable, such as BROAM_XOLOTL_URL for --xolotl-url.",
    "",
    ...all.map(([name, text]) => `  ${name.padEnd(width)}  ${text}`),
    "",
    "Exit codes: 0 when it was stopped, 1 when it cannot start, 2 for a command that is none.",
  ].join("\n");
}

async function main([command, ...given]: readonly string[]): Promise<number> {
  const all = [command, ...given];
  if (all.includes("--version")) return void console.log(VERSION), 0;
  if (command === undefined || all.includes("--help") || all.includes("-h")) return void console.log(help()), command === undefined ? 2 : 0;
  if (command !== "serve") return void console.error(`Broam has no command "${command}".\n\n${help()}`), 2;

  console.log(`broam ${VERSION}`);
  try {
    const service = await Service.start(loadService({ arguments: given, environment: process.env, folder: process.cwd(), home: homedir() }));
    console.log(`Ready on ${service.url.replace("http://", "")}. Nothing waits until someone sets a share or a limit.`);
    const { promise: stopped, resolve } = Promise.withResolvers<void>();
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
    await stopped;
    // A request that is under way can take longer than whoever stops Broam waits.
    setTimeout(() => process.exit(0), 5000).unref();
    await service.stop();
    return 0;
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    console.error(`${styleText("red", "✗", { stream: process.stderr })} Broam cannot start.\n${error.problems.map((problem) => `  ${problem.replaceAll("\n", "\n  ")}`).join("\n")}`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
