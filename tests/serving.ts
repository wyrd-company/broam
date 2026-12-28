import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadService } from "../src/configuration/service.ts";
import type { JoinAnswer, PeopleActions, Refusal } from "../src/interface/http-api.generated.ts";
import type { Log } from "../src/log.ts";
import { INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { Service } from "../src/service.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store, type SettledPeriod } from "../src/store/store.ts";
import { assertDefined, assertResult } from "./definition.ts";
import { KiroshiStandIn } from "./stand-ins/kiroshi.ts";
import { T3CodeStandIn, type StandInThread } from "./stand-ins/t3code.ts";
import { XolotlStandIn } from "./stand-ins/xolotl.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const silent: Log = { good: () => undefined, bad: () => undefined, plain: () => undefined };

/** Broam with stand-ins for everything around it, on a clock that the test holds, and one workspace that has joined. Every answer is checked against the definition. */
export class Serving {
  readonly clock = { now: MONDAY };
  readonly kiroshi = new KiroshiStandIn();
  readonly box = new T3CodeStandIn("build-box");
  xolotl!: XolotlStandIn;
  broam!: Service;
  token = "";
  readonly #folder = mkdtempSync(join(tmpdir(), "broam-serving-"));
  readonly #used = new Map<string, number>();

  static async start(): Promise<Serving> {
    const serving = new Serving();
    await Promise.all([serving.kiroshi.start(), serving.box.start()]);
    serving.xolotl = await XolotlStandIn.start(() => serving.clock.now);
    serving.xolotl.keys.set("xol_box", "agents/build-box");
    writeFileSync(join(serving.#folder, "config.yml"), `xolotl:\n  url: ${serving.xolotl.url}\n  key: {file: key}\nkiroshi:\n  url: ${serving.kiroshi.url}\nlisten-address: 127.0.0.1:0\nstate-dir: data\n`);
    writeFileSync(join(serving.#folder, "key"), serving.xolotl.key);
    await serving.restart();
    serving.token = (await serving.join()).token;
    await serving.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "broam-hook-setup", "waits-until": new Date().toISOString(), trial: true });
    return serving;
  }

  async restart(): Promise<void> {
    await this.broam?.stop();
    this.broam = await Service.start(loadService({ arguments: ["--config", join(this.#folder, "config.yml")], environment: {}, folder: this.#folder, home: this.#folder }), { log: silent, now: () => this.clock.now, runs: false, isApart: false });
  }

  /** Every week that is settled, as Broam's file has it. Broam starts again after that. */
  async settled(window = "7d"): Promise<SettledPeriod[]> {
    await this.broam.stop();
    const store = new Store(join(this.#folder, "data"));
    const periods = store.periodsOf({ provider: "claude", account: "claude-1", window });
    store.close();
    this.broam = undefined as never;
    await this.restart();
    return periods;
  }

  async stop(): Promise<void> {
    await this.broam.stop();
    await Promise.all([this.xolotl.stop(), this.box.stop(), this.kiroshi.stop()]);
    rmSync(this.#folder, { recursive: true, force: true });
  }

  join(): Promise<JoinAnswer> {
    return this.automation("POST", "/v1/workspaces", { server: { id: this.box.id, name: this.box.name }, addresses: [this.box.url], "pairing-code": this.box.pairingCode(), "client-keys": [{ sha256: createHash("sha256").update("xol_box").digest("hex"), "coding-agents": ["claude-code", "codex"] }] });
  }

  /** Asks as something in the workspace. `path` is that of the definition, and `parts` fill it in. */
  async automation<Answer>(method: string, path: string, body?: unknown, parts: Record<string, string> = {}, status = 200): Promise<Answer> {
    const there = path.replaceAll(/\{(\w+)\}/gu, (_, name: string) => encodeURIComponent(parts[name]!));
    const answer = await fetch(`${this.broam.url}${there}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const read = (await answer.json()) as Answer;
    assert.equal(answer.status, status, JSON.stringify(read));
    assertDefined(method, path, answer.status, read);
    return read;
  }

  /** What a person's call gives, or why it is refused. */
  async asked<Action extends keyof PeopleActions>(action: Action, payload: PeopleActions[Action]["payload"]): Promise<{ readonly result?: PeopleActions[Action]["result"]; readonly refused?: Refusal }> {
    const answer = await fetch(`${this.broam.url}/v1/people`, this.kiroshi.signed(action, payload));
    const read = (await answer.json()) as { readonly result?: PeopleActions[Action]["result"]; readonly refused?: Refusal };
    assertDefined("POST", "/v1/people", answer.status, read);
    if (read.result !== undefined) assertResult(action, read.result);
    return read;
  }
  async person<Action extends keyof PeopleActions>(action: Action, payload: PeopleActions[Action]["payload"]): Promise<PeopleActions[Action]["result"]> {
    const { result, refused } = await this.asked(action, payload);
    return result ?? assert.fail(JSON.stringify(refused));
  }
  /** Makes a change with an ID of its own. */
  change<Action extends keyof PeopleActions>(action: Action, payload: Omit<PeopleActions[Action]["payload"], "change-id">, id: string = randomUUID()): Promise<PeopleActions[Action]["result"]> {
    return this.person(action, { "change-id": id, ...payload } as PeopleActions[Action]["payload"]);
  }

  /** Has threads work until a time, each at so many percent of Claude's week an hour. A thread's conversation has its name. */
  async work(to: Seconds, threads: Record<string, number>): Promise<void> {
    for (let at = this.clock.now; at < to; at += INTERVAL) {
      for (const [thread, pace] of Object.entries(threads)) {
        const percent = (pace * INTERVAL) / 3600;
        this.xolotl.log.push({ at, client: "agents/build-box", session: sessionDigest("claude-code", thread), price: percent * 10 });
        this.#used.set("claude", (this.#used.get("claude") ?? 0) + percent);
      }
      this.read(Math.floor((this.#used.get("claude") ?? 0) + 1e-9), at + INTERVAL - MINUTE);
    }
    this.clock.now = to;
    await this.broam.look();
    // Whose the conversations are is known once the threads were read.
    await until(async () => (await this.broam.look(), (await this.person("overview", {})).workspaces[0]!["without-thread"].length === 0));
  }

  /** The provider begins a week. */
  reset(): void {
    this.#used.clear();
  }

  /** Has Xolotl read Claude's week. */
  read(used: number, at: Seconds): void {
    const week = MONDAY + Math.floor((at - MONDAY) / WEEK) * WEEK;
    this.xolotl.reads.push({ at, provider: "claude", windows: [{ name: "7d", used, resetsAt: week + WEEK, length: WEEK }] });
  }

  /** Has a thread somewhere in the workspace, and waits until Broam knows it. */
  async thread(id: string, rest: Partial<StandInThread> = {}): Promise<void> {
    this.box.setThread({ id, project: "shop", title: id, ranAt: this.clock.now, conversations: [{ driver: "claudeAgent", id }], ...rest });
    // T3 Code tells its changes in their order, so when Broam knows the one after this, it knows this.
    const next = randomUUID();
    this.box.setThread({ id: next, project: "shop", title: "" });
    await until(async () => (await this.person("threads", { threads: [{ workspace: this.box.id, thread: next }] })).threads.length === 1);
  }
}
