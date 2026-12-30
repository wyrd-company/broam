import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HeldThread } from "../src/interface/http-api.generated.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Serving } from "./serving.ts";
import { Desk, type Agent } from "./stand-ins/desk.ts";
import { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { until } from "./until.ts";

/** Broam on the real clock with a T3 Code whose coding agents work, and one budget that a test opens and closes. */
export class Holding {
  readonly serving: Serving;
  readonly desk: Desk;
  readonly #home: string;
  readonly #others: T3CodeStandIn[] = [];

  private constructor(serving: Serving, home: string) {
    this.serving = serving;
    this.#home = home;
    this.desk = new Desk(serving.box, { home, broam: serving.broam.url, get token() { return serving.token; } }, serving.xolotl.url, "xol_box");
  }

  /** Re-joins the main workspace after it was removed, updates the hook token, and waits for Broam to follow it again. */
  async rejoin(): Promise<void> {
    const joined = await this.serving.join();
    this.serving.token = joined.token;
    writeFileSync(join(this.#home, ".config/broam/hook.yml"), `broam-url: ${this.serving.broam.url}\ntoken: {value: ${this.serving.token}}\n`);
    await until(() => this.serving.box.isFollowed);
  }

  /** Has another workspace join, with a server of its own and under the same budget. */
  async another(name: string): Promise<{ readonly box: T3CodeStandIn; readonly desk: Desk; readonly token: string }> {
    const { serving } = this;
    const box = await new T3CodeStandIn(name).start();
    this.#others.push(box);
    box.limits = serving.box.limits;
    serving.xolotl.keys.set(`xol_${name}`, `agents/${name}`);
    const { token } = await serving.join(box, `xol_${name}`);
    await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [serving.box, ...this.#others].map(({ id }) => ({ kind: "workspace", workspace: id })) });
    // A turn that began before Broam followed it would go ahead.
    await until(() => box.isFollowed);
    return { box, token, desk: new Desk(box, { home: this.#home, broam: serving.broam.url, token }, serving.xolotl.url, `xol_${name}`) };
  }

  static async start(prepare?: (serving: Serving) => void): Promise<Holding> {
    const serving = await Serving.start(true, prepare);
    const home = mkdtempSync(join(tmpdir(), "broam-holding-"));
    const holding = new Holding(serving, home);
    mkdirSync(join(home, ".config/broam"), { recursive: true });
    writeFileSync(join(home, ".config/broam/hook.yml"), `broam-url: ${serving.broam.url}\ntoken: {value: ${serving.token}}\n`);
    // What T3 Code says of Antigravity comes after the first look.
    await until(async () => (await serving.broam.look(), (await serving.person("overview", {})).division.pools.length === 3));
    await serving.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "workspace", workspace: serving.box.id }] } });
    // A turn that began before Broam followed it would go ahead.
    await until(() => serving.box.isFollowed);
    return holding;
  }

  /** Runs a test with a Broam of its own. */
  static with(work: (broam: Holding, desk: Desk) => Promise<void>, prepare?: (serving: Serving) => void): () => Promise<void> {
    return async () => {
      const broam = await Holding.start(prepare);
      try {
        await work(broam, broam.desk);
      } finally {
        await broam.stop();
      }
    };
  }

  /** The same with the real hook command. On a machine that is too busy to start it in time, turns go ahead, and it is tried again. */
  static withCommand(work: (broam: Holding, desk: Desk) => Promise<void>, prepare?: (serving: Serving) => void): () => Promise<void> {
    return async () => {
      for (let left = 3; ; left--) {
        let isTooBusy = false;
        try {
          const broam = await Holding.start(prepare);
          try {
            broam.desk.startsCommand = true;
            return await work(broam, broam.desk);
          } finally {
            await broam.stop();
            isTooBusy = broam.desk.isTooBusy || broam.serving.said.some((text) => /went ahead: (the decision came too late|Xolotl did not take up|T3 Code did not say which run it was \(The operation was aborted due to timeout\))/u.test(text));
          }
        } catch (error) {
          if (left === 0 || !isTooBusy) throw error;
        }
      }
    };
  }

  async stop(): Promise<void> {
    await this.desk.settle();
    await this.serving.stop();
    await Promise.all(this.#others.map((box) => box.stop()));
    rmSync(this.#home, { recursive: true, force: true });
  }

  /** Takes everything from the budget, so that it blocks every turn from now on. */
  async close(): Promise<void> {
    await this.#share(0);
  }
  /** Gives it something, so that nothing blocks a turn. */
  async open(): Promise<void> {
    await this.#share(10);
  }
  /** Sets the budget's share on one weekly pool (or all pools when `pool` is `null`). */
  async shareOn(pool: string | null, share: number | null): Promise<void> {
    await this.serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool, share }] });
  }
  async #share(share: number): Promise<void> {
    await this.shareOn(null, share);
  }

  /** The threads that a person sees as held. */
  async held(): Promise<readonly HeldThread[]> {
    return (await this.serving.person("overview", {}))["held-threads"];
  }
  async heldNames(): Promise<string[]> {
    return (await this.held()).map(({ thread }) => thread.thread);
  }
  async isHeld(id: string, isHeld = true): Promise<void> {
    await until(async () => (await this.heldNames()).includes(id) === isHeld);
  }

  /** The requests that a thread's conversation sent to the gateway, each by what became of it. */
  asked(id: string, agent: Agent): string[] {
    const session = sessionDigest(agent, this.desk.conversation(id));
    return this.serving.xolotl.holds.asked.filter((one) => one.session === session).map(({ isRefused }) => (isRefused ? "refused" : "answered"));
  }
  /** Whether the gateway refuses a thread's conversation now. */
  isOnHold(id: string, agent: Agent): boolean {
    return this.serving.xolotl.holds.held.includes(sessionDigest(agent, this.desk.conversation(id)));
  }
}
