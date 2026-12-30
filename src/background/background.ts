import { once } from "node:events";
import { Worker } from "node:worker_threads";

import { SecretError } from "../configuration/secrets.ts";
import type { Going } from "../decisions/standing.ts";
import type { Seconds } from "../pools/types.ts";
import { XolotlError } from "../sources/xolotl.ts";
import { OtherVersionError } from "../store/database.ts";
import { Tasks, type Setup, type Stands } from "./tasks.ts";

/** What can be asked of the background, by the name of the task. */
type Task = { [Name in keyof Tasks]: Tasks[Name] extends (...given: never) => unknown ? Name : never }[keyof Tasks];
type Given<Name extends Task> = Parameters<Tasks[Name]>;
export type Answer<Name extends Task> = Awaited<ReturnType<Tasks[Name]>>;

/** What goes to the background. */
export interface Asked {
  readonly id: number;
  readonly now: Seconds;
  readonly task: Task;
  readonly given: readonly unknown[];
}
/** What comes from it: an answer, or where everything stands now. That comes before the answer to what changed it. */
export type Said = { readonly id: number; readonly answer: unknown } | { readonly id: number; readonly failed: Failed } | { readonly stands: Stands };

/** An error that goes from one thread to another, where its class would be lost. */
export interface Failed {
  readonly of: "xolotl" | "secret" | "version" | null;
  readonly kind?: string;
  readonly message: string;
  readonly code?: string;
  readonly stack?: string;
}
export function failedBy(error: unknown): Failed {
  const { message, stack, code, kind } = error as Error & { readonly code?: string; readonly kind?: string };
  const of = error instanceof XolotlError ? "xolotl" : error instanceof SecretError ? "secret" : error instanceof OtherVersionError ? "version" : null;
  return { of, message, ...(kind === undefined ? {} : { kind }), ...(code === undefined ? {} : { code }), ...(stack === undefined ? {} : { stack }) };
}
export function errorOf({ of, kind, message, code, stack }: Failed): Error {
  if (of === "xolotl") return new XolotlError(kind as XolotlError["kind"], message);
  if (of === "secret") return new SecretError(kind as SecretError["kind"], message);
  if (of === "version") return new OtherVersionError(kind as OtherVersionError["kind"], message);
  return Object.assign(new Error(message), { code, stack });
}

/** Does a task and says what came of it. */
export async function perform(tasks: Tasks, { id, now, task, given }: Asked): Promise<Said> {
  tasks.now = now;
  try {
    return { id, answer: await (tasks[task] as (...given: readonly unknown[]) => unknown).apply(tasks, [...given]) };
  } catch (error) {
    return { id, failed: failedBy(error) };
  }
}

interface Connection {
  readonly send: (asked: Asked) => void;
  readonly end: () => Promise<unknown>;
}

/** Everything that takes long, in a thread of its own, so that no hook ever waits for it. */
export class Background {
  readonly #now: () => Seconds;
  readonly #send: (asked: Asked) => void;
  readonly #end: () => Promise<unknown>;
  readonly #waiting = new Map<number, PromiseWithResolvers<unknown>>();
  #last = 0;
  #stands: Stands | undefined;
  /** Who has to look again when something can have changed. */
  changed: () => void = () => undefined;

  private constructor(now: () => Seconds, connect: (hear: (said: Said) => void) => Connection) {
    this.#now = now;
    const { send, end } = connect((said) => this.#hear(said));
    [this.#send, this.#end] = [send, end];
  }

  /** Starts it, with what loans depend on as it was written down last. With `isApart` false it works in this thread, which a test can wait for without starting another. */
  static async start(setup: Setup, now: () => Seconds, isApart = true, going: Going = { held: [], claims: [] }): Promise<Background> {
    const background = new Background(now, (hear) => {
      if (!isApart) {
        const tasks = new Tasks(setup, now(), (stands) => hear(structuredClone({ stands })));
        return { send: (asked) => void perform(tasks, structuredClone(asked)).then((said) => hear(structuredClone(said))), end: async () => tasks.close() };
      }
      const worker = new Worker(new URL("./thread.ts", import.meta.url), { workerData: { setup, now: now() } });
      worker.on("message", hear);
      let isEnding = false;
      // Without it Broam knows nothing new. An error in it ends Broam by itself, and so does an end without one, so that whatever runs Broam starts it again.
      worker.once("exit", (code) => {
        if (!isEnding) throw new Error(`The thread in the background has ended (${code}).`);
      });
      return {
        send: (asked) => worker.postMessage(asked),
        end: async () => {
          isEnding = true;
          worker.postMessage(null);
          await once(worker, "exit");
        },
      };
    });
    try {
      // Until everything that is recorded was worked out, nothing would seem to be blocked.
      await background.ask("pass", { workspaces: [], held: [], running: [], going });
    } catch (error) {
      await background.#end().catch(() => undefined);
      throw error;
    }
    return background;
  }

  /** Where everything stands, as it was worked out last. */
  get stands(): Stands {
    return this.#stands!;
  }

  ask<Name extends Task>(task: Name, ...given: Given<Name>): Promise<Answer<Name>> {
    const waiting = Promise.withResolvers<unknown>();
    const id = ++this.#last;
    this.#waiting.set(id, waiting);
    this.#send({ id, now: this.#now(), task, given });
    return waiting.promise as Promise<Answer<Name>>;
  }

  #hear(said: Said): void {
    if ("stands" in said) {
      this.#stands = said.stands;
      return this.changed();
    }
    const waiting = this.#waiting.get(said.id)!;
    this.#waiting.delete(said.id);
    if ("failed" in said) waiting.reject(errorOf(said.failed));
    else waiting.resolve(said.answer);
  }

  /** Lets what is under way end, and closes the store. */
  async stop(): Promise<void> {
    await Promise.allSettled([...this.#waiting.values()].map(({ promise }) => promise));
    await this.#end();
  }
}
