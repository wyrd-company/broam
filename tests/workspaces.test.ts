import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";

import type { Division, GateList, Label, NewBudget, Slice } from "../src/interface/http-api.generated.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Holding } from "./holding.ts";
import { Serving } from "./serving.ts";
import { T3CodeStandIn } from "./stand-ins/t3code.ts";
import { MONDAY } from "./told.ts";
import { until } from "./until.ts";

const AGENTS = ["claude-code", "codex", "antigravity"] as const;

suite("holding a workspace to budgets, only measuring it, or removing it", { concurrency: 4 }, () => {
  test("a new workspace starts held, measured only lets held threads go on and admits turns, and re-joining keeps it", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const workspace = serving.box.id;
    assert.equal((await serving.person("overview", {})).workspaces[0]!.held, true);
    assert.equal((await serving.asked("workspace.hold", { "change-id": randomUUID(), workspace: "no-such", held: false })).refused!.code, "not-found");

    await broam.close();
    for (const agent of AGENTS) {
      desk.open(agent, agent);
      const refused = desk.send(agent);
      assert.equal((await desk.over(agent, refused)).failure?.class, "usage_limit");
      await broam.isHeld(agent);
    }
    assert.equal(broam.isOnHold("claude-code", "claude-code"), true);
    assert.equal(broam.isOnHold("codex", "codex"), true);

    const holdId = randomUUID();
    const answer = await serving.change("workspace.hold", { workspace, held: false }, holdId);
    assert.ok(answer["undo-until"] !== null);
    assert.equal((await serving.person("overview", {})).workspaces[0]!.held, false);
    // Same change-id again returns the first answer and changes nothing.
    assert.deepEqual(await serving.change("workspace.hold", { workspace, held: true }, holdId), answer);
    assert.equal((await serving.person("overview", {})).workspaces[0]!.held, false);

    // Holds end and every held thread goes on.
    await until(() => !broam.isOnHold("claude-code", "claude-code") && !broam.isOnHold("codex", "codex"));
    await until(() => AGENTS.every((agent) => desk.runs(agent).length === 2 && desk.story(agent).at(-1) === "completed"));
    assert.deepEqual(await broam.heldNames(), []);

    // New turns are admitted without refusal while measured only.
    for (const agent of AGENTS) {
      const next = desk.send(agent);
      assert.equal((await desk.over(agent, next)).status, "completed");
    }
    // Re-joining keeps the workspace measured only.
    assert.equal((await serving.join()).held, false);
    assert.deepEqual(serving.said, []);
  }));

  test("switching a workspace while a run is in progress never stops it, and switching back holds the next turn and idle Codex", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const workspace = serving.box.id;
    await broam.close();

    // Start measured only: run in progress and idle Codex thread.
    await serving.change("workspace.hold", { workspace, held: false });
    desk.open("idle-codex", "codex");
    await desk.over("idle-codex", desk.send("idle-codex"));
    desk.open("running", "claude-code");
    const long = desk.send("running", { requests: [20, 20, 20], tool: 500 });
    await until(() => desk.run("running", long).hasWorked === true);

    // Switch back to held while `long` is in progress: `long` finishes cleanly and idle Codex goes on hold.
    await serving.change("workspace.hold", { workspace, held: true });
    await desk.steer("running");
    assert.equal((await desk.over("running", long)).status, "completed");
    await until(() => broam.isOnHold("idle-codex", "codex"));

    // Next turn on `running` is now held.
    const next = desk.send("running");
    assert.equal((await desk.over("running", next)).failure?.class, "usage_limit");
    await broam.isHeld("running");

    // Switch to measured only while another run is in progress (in another thread, on an open budget first? Here we start a turn via measured only).
    await serving.change("workspace.hold", { workspace, held: false });
    await until(() => desk.runs("running").length === 3 && desk.story("running").at(-1) === "completed");
    await until(() => !broam.isOnHold("idle-codex", "codex"));
    assert.deepEqual(serving.said, []);
  }));

  test("undoing workspace.hold with a held thread and a running thread puts back holding while letting work that went on finish", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const workspace = serving.box.id;

    // Thread `running` starts while budget is open.
    desk.open("running", "claude-code");
    const inFlight = desk.send("running", { requests: [20, 20, 20], tool: 600 });
    await until(() => desk.run("running", inFlight).hasWorked === true);

    // Close budget and hold `held` thread.
    await broam.close();
    desk.open("held", "claude-code");
    const refused = desk.send("held");
    assert.equal((await desk.over("held", refused)).failure?.class, "usage_limit");
    await broam.isHeld("held");

    // Switch to measured only: continuation is sent for `held`. Immediately undo back to held!
    const switchId = randomUUID();
    await serving.change("workspace.hold", { workspace, held: false }, switchId);
    await until(() => desk.dispatched.length === 1);
    await serving.change("change.undo", { undo: switchId });
    assert.equal((await serving.person("overview", {})).workspaces[0]!.held, true);

    // Both the in-flight run and the continuation that was just sent finish without being cut off.
    assert.equal((await desk.over("running", inFlight)).status, "completed");
    await until(() => desk.runs("held").length === 2 && desk.story("held").at(-1) === "completed");

    // A new turn on `held` is refused again because the workspace is held again.
    const after = desk.send("held");
    assert.equal((await desk.over("held", after)).failure?.class, "usage_limit");
    await broam.isHeld("held");

    // Saving the same value twice prevents undoing the first.
    const first = randomUUID();
    await serving.change("workspace.hold", { workspace, held: true }, first);
    await serving.change("workspace.hold", { workspace, held: true });
    assert.deepEqual((await serving.asked("change.undo", { "change-id": randomUUID(), undo: first })).refused, { code: "cannot-undo", message: "Something newer changed the same." });
  }));

  test("switching to measured only while its server is away ends holds at once, affects no other workspace, and continues once back", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const other = await broam.another("other-box");
    await broam.close();

    desk.open("away", "claude-code");
    await desk.over("away", desk.send("away"));
    await broam.isHeld("away");
    assert.equal(broam.isOnHold("away", "claude-code"), true);

    other.desk.open("stays", "claude-code");
    await other.desk.over("stays", other.desk.send("stays"));
    await broam.isHeld("stays");

    // Primary server goes away.
    await serving.box.stop();
    await serving.change("workspace.hold", { workspace: serving.box.id, held: false });
    // Holds of the away server end immediately, while the other workspace stays held.
    await until(() => !broam.isOnHold("away", "claude-code"));
    assert.equal(serving.xolotl.holds.held.includes(sessionDigest("claude-code", other.desk.conversation("stays"))), true);
    assert.equal(other.desk.runs("stays").length, 1);

    // Once the server returns, its held thread goes on by itself.
    await serving.box.start();
    await until(() => desk.runs("away").length === 2 && desk.story("away").at(-1) === "completed");
    assert.deepEqual(await broam.heldNames(), ["stays"]);
  }));

  test("stopping Broam right after setting measured only keeps the setting and lets held threads go on after restart", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    await broam.close();

    desk.open("held", "claude-code");
    await desk.over("held", desk.send("held"));
    await broam.isHeld("held");

    // Stop T3 Code so continuation cannot happen before Broam restarts.
    await serving.box.stop();
    await serving.change("workspace.hold", { workspace: serving.box.id, held: false });
    await serving.halt();

    // Bring both back: setting persisted and held thread goes on.
    await serving.box.start();
    await serving.restart();
    assert.equal((await serving.person("overview", {})).workspaces[0]!.held, false);
    await until(() => desk.runs("held").length === 2 && desk.story("held").at(-1) === "completed");
    assert.deepEqual(await broam.heldNames(), []);
  }));

  test("removing a workspace stops its token, clears its holds, held threads and runs in progress, and undo restores it with a held and a running thread", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const workspace = serving.box.id;
    const other = await broam.another("other-box");

    // Start a running turn on `running` while open.
    desk.open("running", "claude-code");
    const inFlight = desk.send("running", { requests: [20, 20, 20], tool: 1200 });
    await until(() => desk.run("running", inFlight).hasWorked === true);

    // Close budget and hold `held` on primary and `other-held` on other.
    await broam.close();
    desk.open("held", "claude-code");
    await desk.over("held", desk.send("held"));
    await broam.isHeld("held");
    assert.equal(broam.isOnHold("held", "claude-code"), true);

    desk.open("idle-codex", "codex");
    await serving.change("workspace.hold", { workspace, held: false });
    await desk.over("idle-codex", desk.send("idle-codex"));
    await serving.change("workspace.hold", { workspace, held: true });
    // `held` went on during the brief measured-only toggle; hold it again now!
    await until(() => desk.runs("held").length === 2 && desk.story("held").at(-1) === "completed");
    await desk.over("held", desk.send("held"));
    await broam.isHeld("held");
    await until(() => broam.isOnHold("idle-codex", "codex"));

    other.desk.open("other-held", "claude-code");
    await other.desk.over("other-held", other.desk.send("other-held"));
    await broam.isHeld("other-held");

    // Start another running thread right before removal (by opening briefly or steering? `inFlight` is already running!).
    const running2 = desk.run("running", inFlight).status === "running" ? inFlight : null;
    assert.notEqual(running2, null);

    // Remove the primary workspace.
    const removeId = randomUUID();
    const removed = await serving.change("workspace.remove", { workspace }, removeId);
    assert.ok(removed["undo-until"] !== null);
    assert.equal((await serving.asked("workspace.remove", { "change-id": randomUUID(), workspace })).refused!.code, "not-found");

    // Token stops working at once.
    await serving.automation("GET", "/v1/gates", undefined, {}, 401);
    await serving.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "x", "waits-for": 1000 }, {}, 401);
    await serving.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "review" }, { thread: "held" }, 401);

    // Overview no longer lists the workspace or its held threads, and budget covers no longer name it.
    const page = await serving.person("overview", {});
    assert.deepEqual(page.workspaces.map(({ id }) => id), [other.box.id]);
    assert.deepEqual(page["held-threads"].map(({ thread }) => thread.thread), ["other-held"]);
    const storefront = page.division.budgets.find(({ id }) => id === "storefront")!;
    assert.equal(storefront.covers.some((source) => source.kind !== "thread-group" && source.workspace === workspace), false);

    // Its conversations are off hold in Xolotl, while the other workspace's stay on hold.
    await until(() => !broam.isOnHold("held", "claude-code") && !broam.isOnHold("idle-codex", "codex"));
    assert.equal(serving.xolotl.holds.held.includes(sessionDigest("claude-code", other.desk.conversation("other-held"))), true);

    // Its T3 Code session is still in broam.db while undo is open, and T3 Code still has it.
    assert.equal(serving.sessionsOf(workspace), 1);
    assert.ok(serving.box.sessions.size >= 1);

    // Undo restores the workspace, its token, its covers, its held thread, and idle Codex hold, without stopping the running thread.
    await serving.change("change.undo", { undo: removeId });
    await serving.automation<GateList>("GET", "/v1/gates");
    const restored = await serving.person("overview", {});
    assert.equal(restored.workspaces.some(({ id, held }) => id === workspace && held === true), true);
    assert.equal(restored.division.budgets.find(({ id }) => id === "storefront")!.covers.some((source) => source.kind === "workspace" && source.workspace === workspace), true);
    await broam.isHeld("held");
    await until(() => broam.isOnHold("idle-codex", "codex"));
    assert.equal((await desk.over("running", inFlight)).status, "completed");

    // Once the budget opens, the restored held thread goes on by itself.
    await broam.open();
    await until(() => desk.runs("held").length === 4 && desk.story("held").at(-1) === "completed");
    await until(() => other.desk.runs("other-held").length === 2 && other.desk.story("other-held").at(-1) === "completed");
  }));

  test("removing a workspace while its server is away or Xolotl is silent leaves another workspace unaffected", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const other = await broam.another("other-box");
    await broam.close();

    desk.open("dead-box-held", "claude-code");
    await desk.over("dead-box-held", desk.send("dead-box-held"));
    await broam.isHeld("dead-box-held");

    // Both the removed workspace's server AND Xolotl stop answering!
    await serving.box.stop();
    serving.xolotl.isSilent = true;
    await serving.change("workspace.remove", { workspace: serving.box.id });
    assert.deepEqual((await serving.person("overview", {})).workspaces.map(({ id }) => id), [other.box.id]);
    assert.deepEqual(await broam.heldNames(), []);

    // Xolotl comes back; the other workspace still works normally (holds and releases).
    serving.xolotl.isSilent = false;
    other.desk.open("healthy", "claude-code");
    await other.desk.over("healthy", other.desk.send("healthy"));
    await broam.isHeld("healthy");
    await broam.open();
    await until(() => other.desk.runs("healthy").length === 2 && other.desk.story("healthy").at(-1) === "completed");
  }));

  test("removing a workspace ends its claims and frees the turn to borrow for another workspace at once", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const own = ({ budgets }: Division, id: string): Slice => budgets.find((budget) => budget.id === id)!.pools[0]!.own;
    const storefront = async (): Promise<Slice> => own((await serving.person("overview", {})).division, "storefront");
    const billing = async (): Promise<Slice> => own((await serving.person("overview", {})).division, "billing");
    await until(async () => (await serving.broam.look(), (await storefront()).used > 25));

    // Add a second workspace under `billing`, which also passed its share (higher borrowed/share load than Storefront).
    const other = await broam.another("other-box");
    other.box.setThread({ id: "old-b", project: "shop", ranAt: serving.clock.now, conversations: [{ driver: "claudeAgent", id: "old-b" }] });
    await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: serving.box.id }] });
    await serving.change("budget.add", { budget: { name: "Billing", product: null, share: 10, covers: [{ kind: "workspace", workspace: other.box.id }] } });
    // Storefront: share 25%, used ~26% (load 0.04). Billing: share 10%, used ~12% (load 0.20).
    await serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 25 }] });
    await until(async () => (await serving.broam.look(), (await billing()).used > 11));
    // Hold a thread in Billing while Storefront holds the turn to borrow (load 0.04 < 0.20).
    assert.equal((await storefront()).state, "open");
    assert.equal((await billing()).state, "closed");
    other.desk.open("waits-for-turn", "claude-code");
    assert.equal((await other.desk.over("waits-for-turn", other.desk.send("waits-for-turn"))).failure?.class, "usage_limit");
    await broam.isHeld("waits-for-turn");

    // Hold a thread in Storefront too (explicitly labelled `storefront`, so only ending its claim frees Storefront's turn).
    await serving.change("lending.save", { budget: "unassigned", lends: false });
    desk.open("borrower", "claude-code");
    await serving.automation<Label>("PUT", "/v1/threads/{thread}/label", { owner: "storefront" }, { thread: "borrower" });
    assert.equal((await desk.over("borrower", desk.send("borrower"))).failure?.class, "usage_limit");
    await broam.isHeld("borrower");

    // Take `borrower`'s dispatch on primary server without starting a run, so Storefront gets the turn and holds a live `run: null` claim!
    const take = serving.box.onDispatch;
    let dispatched = false;
    serving.box.onDispatch = (sent) => {
      if (sent.threadId === "borrower") {
        dispatched = true;
        return null;
      }
      return take(sent);
    };
    await serving.change("lending.save", { budget: "unassigned", lends: true });
    await until(() => dispatched);
    // Storefront holds the turn via `borrower`'s live claim, so Billing stays closed and `waits-for-turn` stays held.
    assert.equal((await storefront()).state, "open");
    assert.equal((await billing()).state, "closed");

    // Remove the primary workspace: its claim ends and Billing gets the turn to borrow AT ONCE!
    await serving.change("workspace.remove", { workspace: serving.box.id });
    assert.equal((await billing()).state, "open");
    await until(() => serving.box.connected === 0);
    await until(() => other.desk.runs("waits-for-turn").length === 2 && other.desk.story("waits-for-turn").at(-1) === "completed");
    assert.deepEqual(await broam.heldNames(), []);
  }, ({ xolotl: { reads, log }, clock, box }: Serving): void => {
    const { now } = clock;
    const { resetsAt, ...window } = reads.shift()!.windows[0]!;
    const began = resetsAt! - WEEK;
    const read = (at: Seconds, percent: number): (typeof reads)[number] => ({ at, provider: "claude", windows: [{ ...window, used: percent, resetsAt }] });
    const hours = Math.floor((now - began) / HOUR) - 1;
    reads.unshift(...Array.from({ length: hours }, (_, hour) => read(began + hour * HOUR + MINUTE, Math.floor((38 * hour) / hours))));
    reads.push(read(now - 30, 38));
    for (let hour = 0; hour < hours; hour++) {
      log.push({ at: began + hour * HOUR + 10 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "old"), price: 26 });
      log.push({ at: began + hour * HOUR + 10 * MINUTE, client: "agents/other-box", session: sessionDigest("claude-code", "old-b"), price: 12 });
    }
    box.setThread({ id: "old", project: "shop", ranAt: now, conversations: [{ driver: "claudeAgent", id: "old" }] });
  }));

  test("a held thread that T3 Code refuses to continue in either way is marked needs-person in the overview until a person goes on", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    await broam.close();

    // Two held threads: one stays waiting, one will be refused by T3 Code when the budget opens.
    desk.open("stays", "claude-code");
    await desk.over("stays", desk.send("stays"));
    await broam.isHeld("stays");

    desk.open("stuck", "claude-code");
    await desk.over("stuck", desk.send("stuck"));
    await broam.isHeld("stuck");

    const both = await broam.held();
    assert.deepEqual(both.map(({ thread, state, reasons, reopens }) => [thread.thread, state, reasons.length > 0, reopens !== null]), [["stays", "waiting", true, true], ["stuck", "waiting", true, true]]);

    // Make T3 Code refuse both continuation and message for `stuck` alone, then open the budget!
    const take = serving.box.onDispatch;
    serving.box.onDispatch = (sent) => (sent.threadId === "stuck" ? "T3 Code cannot continue this thread" : take(sent));
    await broam.open();

    // `stays` goes on and leaves held-threads; `stuck` stays listed as `needs-person` with empty reasons and null reopens!
    await until(() => desk.runs("stays").length === 2 && desk.story("stays").at(-1) === "completed");
    await until(async () => (await broam.held()).some(({ thread, state }) => thread.thread === "stuck" && state === "needs-person"));
    const [stuck] = await broam.held();
    assert.deepEqual({ thread: stuck!.thread.thread, state: stuck!.state, reasons: stuck!.reasons, reopens: stuck!.reopens, pool: stuck!.pool.id }, { thread: "stuck", state: "needs-person", reasons: [], reopens: null, pool: "claude/7d" });

    // Even if the budget closes again, `stuck` stays `needs-person` while a newly held thread is `waiting`.
    await broam.close();
    desk.open("fresh", "claude-code");
    await desk.over("fresh", desk.send("fresh"));
    await broam.isHeld("fresh");
    assert.deepEqual((await broam.held()).map(({ thread, state, reopens }) => [thread.thread, state, reopens !== null]), [["stuck", "needs-person", false], ["fresh", "waiting", true]]);

    // A person sends a message on `stuck` once open -> it leaves held-threads.
    serving.box.onDispatch = take;
    await broam.open();
    const manual = desk.send("stuck");
    assert.equal((await desk.over("stuck", manual)).status, "completed");
    await until(async () => (await broam.heldNames()).length === 0);
  }));
});

suite("workspace removal accounting, session expiry, and undo refusals", () => {
  const serving = (work: (broam: Serving) => Promise<void>) => async (): Promise<void> => {
    const broam = await Serving.start();
    try {
      await work(broam);
    } finally {
      await broam.stop();
    }
  };
  const used = ({ budgets }: Division): Record<string, number> => Object.fromEntries(budgets.map(({ id, pools }) => [id, pools[0]!.own.used]));
  const near = (actual: number | undefined, expected: number): void => assert.ok(Math.abs(actual! - expected) <= 1, `${actual} is not about ${expected}`);

  test("what a removed workspace used stays in the week with what it was for, later use is unjoined, and its session is deleted after ten minutes", serving(async (broam) => {
    await broam.thread("one");
    await broam.automation<Label>("PUT", "/v1/threads/{thread}/label", { "work-type": "review", operator: "ana" }, { thread: "one" });
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    await broam.work(MONDAY + DAY, { one: 0.5 });
    near(used((await broam.person("overview", {})).division)["storefront"], 12);

    const removeId = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, removeId);
    const after = await broam.person("overview", {});
    assert.deepEqual(after.workspaces, []);
    near(used(after.division)["storefront"], 12);
    assert.deepEqual([after["work-types"].map((one) => one["work-type"]), after.operators.map(({ operator }) => operator)], [["review"], ["ana"]]);
    // Editing the budget afterwards does not erase what the removed workspace used earlier in the week.
    await broam.change("budget.edit", { budget: "storefront", name: "Shop", covers: [] });
    near(used((await broam.person("overview", {})).division)["storefront"], 12);

    // Subsequent usage from its client key counts as unjoined (and in Unassigned), NOT in Storefront!
    const at = broam.clock.now;
    broam.xolotl.log.push({ at, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 40 });
    broam.read(16, at + INTERVAL - MINUTE);
    broam.clock.now = at + INTERVAL;
    await broam.broam.look();
    const later = await broam.person("overview", {});
    assert.deepEqual(later.unjoined.map((one) => one["client-id"]), ["agents/build-box"]);
    near(later.unjoined[0]!.used[0]!.used, 4);
    near(used(later.division)["storefront"], 12);
    near(used(later.division)["unassigned"], 4);

    // Session is still kept at 9 minutes, then deleted once 10 minutes pass and Broam runs a pass.
    broam.clock.now = MONDAY + DAY + 9 * MINUTE;
    await broam.broam.look();
    assert.equal(broam.sessionsOf(broam.box.id), 1);

    broam.clock.now = MONDAY + DAY + 10 * MINUTE + 1;
    await broam.broam.look();
    assert.equal(broam.sessionsOf(broam.box.id), 0, "the T3 Code session key is deleted after ten minutes");
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: removeId })).refused, { code: "cannot-undo", message: "The ten minutes in which this can be put back are over." });

    // The same server can join again as a fresh gated workspace.
    const joined = await broam.join();
    assert.equal(joined.held, true);
    assert.equal((await broam.person("overview", {})).workspaces.length, 1);
  }));

  test("undo of workspace.remove is refused when another server took its key, when it joined again, when its budget was removed, or when the week ended", serving(async (broam) => {
    await broam.thread("one");
    await broam.work(MONDAY + HOUR, { one: 0.25 });
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "workspace", workspace: broam.box.id }] } satisfies NewBudget });

    // Case 1: another server takes its client key -> undo refused as taken.
    const other = await new T3CodeStandIn("other-box").start();
    try {
      const r1 = randomUUID();
      await broam.change("workspace.remove", { workspace: broam.box.id }, r1);
      await broam.join(other, "xol_box");
      assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r1 })).refused, { code: "cannot-undo", message: "It does not fit any more. Something newer took what it would need." });
      await broam.change("workspace.remove", { workspace: other.id });
    } finally {
      await other.stop();
    }

    // Case 2: the same server joins again -> undo refused as changed.
    await broam.join();
    await broam.change("workspace.hold", { workspace: broam.box.id, held: false });
    const r2 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r2);
    const rejoined = await broam.join();
    assert.equal(rejoined.held, true, "re-joining after removal starts gated again");
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r2 })).refused, { code: "cannot-undo", message: "Something newer changed the same." });

    // Case 3: covering budget was removed in between -> undo refused because it does not fit.
    await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: broam.box.id }] });
    const r3 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r3);
    await broam.change("budget.remove", { budget: "storefront" });
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r3 })).refused, { code: "cannot-undo", message: "It does not fit any more. Something newer took what it would need." });

    // Case 4: week ends -> undo refused.
    await broam.join();
    broam.clock.now = MONDAY + WEEK - 2 * MINUTE;
    const r4 = randomUUID();
    const answer = await broam.change("workspace.remove", { workspace: broam.box.id }, r4);
    assert.equal(answer["undo-until"], "2027-03-08T09:00:00Z");
    broam.clock.now = MONDAY + WEEK + MINUTE;
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r4 })).refused, { code: "cannot-undo", message: "A week in which this was changed is over." });
  }));
});
