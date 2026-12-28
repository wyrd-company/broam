import { setTimeout as sleep } from "node:timers/promises";

/** Waits until something is so, and fails when it is not in time. */
export async function until(is: () => boolean | Promise<boolean>, milliseconds = 5000): Promise<void> {
  for (const end = Date.now() + milliseconds; !(await is()); await sleep(10)) if (Date.now() > end) throw new Error(`After ${milliseconds} ms it was still not so: ${is}`);
}
