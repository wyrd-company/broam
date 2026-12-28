// The thread that a `Background` starts. It answers one task after another, in the order in which they come.
import { parentPort, workerData } from "node:worker_threads";

import { trust } from "../configuration/authorities.ts";
import { failedBy, perform, type Asked, type Failed, type Said } from "./background.ts";
import { Tasks, type Setup } from "./tasks.ts";

const { setup, now } = workerData as { readonly setup: Setup; readonly now: number };
const say = (said: Said): void => parentPort!.postMessage(said);

let tasks: Tasks | undefined;
let failed: Failed | undefined;
try {
  // What a thread trusts is its own.
  if (setup.configuration["ca-file"] !== undefined) trust(setup.configuration["ca-file"], "ca-file");
  tasks = new Tasks(setup, now, (stands) => say({ stands }));
} catch (error) {
  // Whoever asks first hears why it did not start.
  failed = failedBy(error);
}

parentPort!.on("message", (asked: Asked | null) => {
  if (asked === null) {
    tasks?.close();
    parentPort!.close();
  } else if (tasks === undefined) say({ id: asked.id, failed: failed! });
  else void perform(tasks, asked).then(say);
});
