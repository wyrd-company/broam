import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ToolList } from "../../src/hook/tool-list.ts";

/** T3 Code's own list of servers for agents, which it keeps in its settings file. It says what was done with it. */
export class ToolListStandIn {
  readonly #file: string;
  /** Each time that it was opened, read, written and closed. */
  readonly done: string[] = [];
  /** Whether this T3 Code has such a list. */
  hasList = true;
  /** What it says when it is changed, in place of doing it. */
  refuses: string | null = null;
  /** The threads that have work in the background, by the provider instance and the title, or `null` when it does not say. */
  busy: readonly (readonly [instance: string, title: string])[] | null = [];

  constructor(stateDir: string) {
    this.#file = join(stateDir, "settings.json");
  }

  get servers(): Record<string, unknown> {
    return (this.#settings()["mcpServers"] as Record<string, unknown> | undefined) ?? {};
  }
  set(servers: Record<string, unknown>): void {
    writeFileSync(this.#file, `${JSON.stringify({ ...this.#settings(), mcpServers: servers }, null, 2)}\n`);
  }

  readonly open = async (): Promise<ToolList> => {
    this.done.push("opened");
    return {
      read: async () => (this.done.push("read"), { hasList: this.hasList, entry: this.hasList ? this.servers["broam"] : undefined }),
      write: async (entry) => {
        if (this.refuses !== null) throw new Error(this.refuses);
        this.done.push(entry === null ? "removed" : "written");
        const { broam: _, ...others } = this.servers;
        this.set(entry === null ? others : { ...others, broam: entry });
      },
      busyThreads: async (instances) => {
        if (this.busy === null) throw new Error("T3 Code gives no threads.");
        return this.busy.filter(([instance]) => instances.has(instance)).map(([, title]) => title);
      },
      close: async () => void this.done.push("closed"),
    };
  };

  #settings(): Record<string, unknown> {
    return JSON.parse(readFileSync(this.#file, "utf8")) as Record<string, unknown>;
  }
}
