import assert from "node:assert/strict";
import { test } from "node:test";

import { INTERVAL } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";

import { rules } from "./serving.ts";

test("a hook has its answer while Broam works out a preview of a large week", Holding.with(async (broam, desk) => {
  const { serving } = broam;
  const { now } = serving.clock;
  // Each of many threads was used in several intervals, for another type of work each time.
  const threads = Array.from({ length: 1500 }, (_, index) => `thread-${index}`);
  const first = Math.floor(now / INTERVAL) * INTERVAL - 8 * INTERVAL;
  for (const [index, id] of threads.entries()) {
    serving.box.threads.set(id, { id, project: "shop", ranAt: first });
    for (let part = 0; part < 8; part++) serving.xolotl.log.push({ at: first + part * INTERVAL + (index % INTERVAL), client: "agents/build-box", session: sessionDigest("claude-code", id), price: 0.01 });
  }
  serving.xolotl.reads.unshift(...Array.from({ length: 9 }, (_, part) => ({ ...serving.xolotl.reads[0]!, at: first + part * INTERVAL + 1 })));
  await serving.restart();
  await serving.broam.look();
  await broam.close();
  desk.open("asks", "claude-code");

  const done: string[] = [];
  const previews = Array.from({ length: 6 }, (_, index) =>
    serving.person("change-set.preview", {
      operations: [{ op: "budget.create", name: `Other ${index}`, kind: "ongoing", share: 1, rules: rules({ projects: [{ workspace: serving.box.id, project: "shop" }] }) }],
    }),
  );
  const all = Promise.all(previews).then(() => done.push("previews"));
  const began = performance.now();
  const run = desk.send("asks");
  const { failure } = await desk.over("asks", run);
  done.push("turn");
  const took = performance.now() - began;
  await all;
  assert.equal(failure?.class, "usage_limit", "the turn was decided");
  assert.ok(took < 1500, `the turn was held after ${Math.round(took)} ms`);
  assert.deepEqual(done, ["turn", "previews"]);
}));
