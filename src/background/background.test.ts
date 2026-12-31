import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suite, test } from "node:test";

import { load } from "../configuration/configuration.ts";
import { SERVICE, type Configuration } from "../configuration/service.ts";
import { OtherVersionError } from "../store/database.ts";
import { XolotlError } from "../sources/xolotl.ts";
import { Store } from "../store/store.ts";
import { Background } from "./background.ts";

const setup = (folder: string) => ({ keyFolder: folder, configuration: load<Configuration>({ ...SERVICE, file: join(folder, "config.yml") }, { arguments: [], environment: { BROAM_XOLOTL_URL: "http://127.0.0.1:9", BROAM_XOLOTL_KEY_VALUE: "xol_1", BROAM_KIROSHI_URL: "http://localhost:3000", BROAM_STATE_DIR: folder }, folder, home: folder }).value });
const inFolder = async (work: (folder: string) => Promise<void>): Promise<void> => {
  const folder = mkdtempSync(join(tmpdir(), "broam-background-"));
  await work(folder).finally(() => rmSync(folder, { recursive: true, force: true }));
};

suite("the background", () => {
  for (const isApart of [true, false]) {
    test(`says what is wrong as if it were here, ${isApart ? "from a thread of its own" : "in this thread"}`, () =>
      inFolder(async (folder) => {
        const before = new Store(folder);
        before.join({ workspace: "before", name: "before", address: "http://before", clients: ["agents/before"], token: "t0", session: "{}" }, 800);
        before.close();
        const claim = { workspace: "before", thread: "one", run: "1", after: null, at: 900, endedAt: null, budget: "shop", parts: { "claude/7d": 0.5 }, isRunning: false };
        const background = await Background.start(setup(folder), () => 1000, isApart, { held: [], claims: [claim] });
        try {
          assert.deepEqual([background.stands.isLimited, background.stands.pools.size, background.stands.claims], [false, 0, [claim]], "what was set aside before a stop counts from the first pass on");
          await assert.rejects(background.ask("read"), (error: unknown) => error instanceof XolotlError && error.kind === "silent" && /does not answer/u.test(error.message));
          // Whoever only reads sees what was written, once the background has said that it is.
          await background.ask("saveProjects", [{ workspace: "none", id: "p", name: "Shop" }]).catch((error: unknown) => assert.match((error as Error).message, /FOREIGN KEY/u));
          await background.ask("join", { workspace: "box", name: "box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" });
          const thread = { workspace: "box", project: "p", parent: null, group: null, latestRun: "r", latestRunAt: 900 };
          await background.ask("saveThreads", [{ ...thread, id: "one", title: "One" }]);
          await background.ask("saveSessions", "box", "one", "r", ["read"]);
          await background.ask("meet", "box", "two", "shown", { ...thread, id: "two", title: "Two" });
          const reader = new Store(folder, "read");
          assert.deepEqual(reader.workspaces().map(({ id }) => id), ["before", "box"]);
          assert.deepEqual(reader.threadSessions().map(({ session, thread: owner, since }) => [session, owner, since]), [["read", "one", 1000], ["shown", "two", 1000]]);
          reader.close();
        } finally {
          await background.stop();
        }
      }));
  }

  test("does not start on a store of another version", () =>
    inFolder(async (folder) => {
      const { DatabaseSync } = await import("node:sqlite");
      const other = new DatabaseSync(join(folder, "broam.db"));
      other.exec("CREATE TABLE usage (start INTEGER); PRAGMA user_version = 7;");
      other.close();
      await assert.rejects(Background.start(setup(folder), () => 0), OtherVersionError);
    }));

  // An error that nobody caught there, and an end without one.
  for (const [how, ends] of [["fails", "worker.postMessage(undefined)"], ["ends", "worker.terminate()"]] as const) {
    test(`takes Broam with it when it ${how}`, () =>
      inFolder(async (folder) => {
        const program = `
          import { Worker } from "node:worker_threads";
          import { Background } from ${JSON.stringify(new URL("background.ts", import.meta.url).href)};
          let worker;
          const { postMessage } = Worker.prototype;
          Worker.prototype.postMessage = function (...sent) { worker = this; return postMessage.apply(this, sent); };
          await Background.start(${JSON.stringify(setup(folder))}, () => 1000);
          console.log("started");
          setTimeout(() => { console.log("still there"); process.exit(0); }, 4000);
          ${ends};`;
        writeFileSync(join(folder, "program.mjs"), program);
        const { status, stdout, stderr } = spawnSync(process.execPath, [join(folder, "program.mjs")], { encoding: "utf8", timeout: 20_000 });
        assert.match(stdout, /started/u, stderr);
        assert.doesNotMatch(stdout, /still there/u);
        assert.notEqual(status, 0);
      }));
  }
});
