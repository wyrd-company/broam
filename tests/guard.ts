// Loaded before every test file, by `--import`. Fails a file whose tests, or a program that they start, look at how this machine is set up, whether or not there is anything to find.
import childProcess from "node:child_process";
import fs, { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { isMainThread } from "node:worker_threads";

/** Where what was looked at is written down, for the test file and all that it starts. */
const RECORD = "BROAM_TEST_GUARD";
// The account's own home folder, also where HOME names another.
const OF_THE_MACHINE = ["/etc/broam", "/etc/claude-code", "/etc/codex", join(userInfo().homedir, ".config/broam")];

function replace(module: object, name: string, by: (original: (...given: any[]) => unknown) => (...given: any[]) => unknown): void {
  const functions = module as Record<string, (...given: any[]) => unknown>;
  functions[name] = Object.assign(by(functions[name]!), functions[name]);
}

function guard(record: string): void {
  for (const name of ["readFileSync", "openSync", "existsSync", "statSync", "lstatSync", "readdirSync"]) {
    replace(fs, name, (original) => (path, ...rest) => {
      const at = typeof path === "string" ? resolve(path) : "";
      if (OF_THE_MACHINE.some((folder) => at === folder || at.startsWith(`${folder}/`))) {
        const error = Object.assign(new Error(`A test looked at ${at}, which belongs to the machine that it runs on.`), { code: "EGUARD" });
        // Whoever looks may take the error for a missing file.
        appendFileSync(record, `${error.stack}\n`);
        throw error;
      }
      return original(path, ...rest);
    });
  }
  // Most programs are started with an environment of their own.
  for (const name of ["spawn", "spawnSync"]) {
    replace(childProcess, name, (original) => (command, given, options) => {
      const env = { ...(options?.env ?? process.env), [RECORD]: record, NODE_OPTIONS: `--import=${import.meta.url}` };
      return original(command, given, { ...options, env });
    });
  }
  syncBuiltinESMExports();
}

const above = process.env[RECORD];
if (above !== undefined) guard(above);
else if (process.env["NODE_TEST_CONTEXT"] !== undefined && isMainThread) {
  const folder = mkdtempSync(join(tmpdir(), "broam-guard-"));
  const record = join(folder, "looked-at");
  appendFileSync(record, "");
  process.env[RECORD] = record;
  guard(record);
  process.on("exit", () => {
    const lookedAt = readFileSync(record, "utf8");
    rmSync(folder, { recursive: true, force: true });
    if (lookedAt === "") return;
    console.error(lookedAt);
    process.exitCode = 1;
  });
}
