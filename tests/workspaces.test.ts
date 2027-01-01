import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { suite, test } from "node:test";

import { Budgets, withoutWorkspace } from "../src/budgets/budgets.ts";
import { Changes } from "../src/changes/changes.ts";
import type { Division, GateList, Label, NewBudget, Slice } from "../src/interface/http-api.generated.ts";
import { Labels } from "../src/labels/labels.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Seconds } from "../src/pools/types.ts";
import { sessionDigest } from "../src/sources/sessions.ts";
import { Store, WORKSPACE_HELD, WORKSPACE_REMOVED } from "../src/store/store.ts";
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
    assert.equal((await serving.asked("workspace.hold", { "change-id": randomUUID(), revision: (await serving.person("overview", {})).division.revision, workspace: "no-such", held: false })).refused!.code, "not-found");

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
    assert.equal((await serving.asked("workspace.remove", { "change-id": randomUUID(), revision: (await serving.person("overview", {})).division.revision, workspace })).refused!.code, "not-found");

    // Token stops working at once.
    await serving.automation("GET", "/v1/gates", undefined, {}, 401);
    await serving.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "x", "waits-for": 1000 }, {}, 401);
    await serving.automation("PUT", "/v1/threads/{thread}/label", { "work-type": "review" }, { thread: "held" }, 401);

    // Overview no longer lists the workspace or its held threads, and budget covers no longer name it.
    const page = await serving.person("overview", {});
    assert.deepEqual(page.workspaces.map(({ id }) => id), [other.box.id]);
    assert.deepEqual(page["held-threads"].map(({ thread }) => thread.thread), ["other-held"]);
    const storefront = page.division.budgets.find(({ id }) => id === "storefront")!;
    assert.equal(storefront.covers!.some((source) => source.kind !== "thread-group" && source.workspace === workspace), false);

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
    assert.equal(restored.division.budgets.find(({ id }) => id === "storefront")!.covers!.some((source) => source.kind === "workspace" && source.workspace === workspace), true);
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

  test("removing a workspace while its run is already running on a loan drops its claim and five-minute grace period at once", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const own = ({ budgets }: Division, id: string): Slice => budgets.find((budget) => budget.id === id)!.pools[0]!.own;
    const storefront = async (): Promise<Slice> => own((await serving.person("overview", {})).division, "storefront");
    const billing = async (): Promise<Slice> => own((await serving.person("overview", {})).division, "billing");
    await until(async () => (await serving.broam.look(), (await storefront()).used > 25));

    const other = await broam.another("other-box");
    other.box.setThread({ id: "old-b", project: "shop", ranAt: serving.clock.now, conversations: [{ driver: "claudeAgent", id: "old-b" }] });
    await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: serving.box.id }] });
    await serving.change("budget.add", { budget: { name: "Billing", product: null, share: 10, covers: [{ kind: "workspace", workspace: other.box.id }] } });
    await serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 25 }] });
    await until(async () => (await serving.broam.look(), (await billing()).used > 11));

    // Billing waits for the turn to borrow while Storefront starts a REAL running loan turn.
    other.desk.open("waits-for-turn", "claude-code");
    assert.equal((await other.desk.over("waits-for-turn", other.desk.send("waits-for-turn"))).failure?.class, "usage_limit");
    await broam.isHeld("waits-for-turn");

    desk.open("active-loan", "claude-code");
    const running = desk.send("active-loan", { requests: [20, 20, 20], tool: 4000 });
    await until(() => desk.run("active-loan", running).hasWorked === true);
    // Refresh standings while the run is actively in progress so Storefront persists its borrower usedAt/usedBy!
    await serving.broam.look();
    assert.equal((await storefront()).state, "open");
    assert.equal((await billing()).state, "closed");

    // Removing the primary workspace drops both its running claim and its 5-minute grace period in the same step.
    await serving.change("workspace.remove", { workspace: serving.box.id });
    assert.equal((await billing()).state, "open");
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

  test("an idle Codex hold refused just before switching to measured only still shows needs-person with its recorded pool", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const workspace = serving.box.id;
    desk.open("idle-codex", "codex");
    await desk.over("idle-codex", desk.send("idle-codex"));
    await broam.close();
    await until(() => broam.isOnHold("idle-codex", "codex"));

    // Pause shell updates so T3 Code reports the refused run only AFTER the workspace switches to measured only,
    // and make T3 Code refuse both continuation and message so Broam leaves the thread to a person.
    const take = serving.box.onDispatch;
    serving.box.onDispatch = (sent) => (sent.threadId === "idle-codex" ? "T3 Code cannot continue this thread" : take(sent));
    serving.box.listTakes = () => 600;
    desk.asksElsewhere.set("codex", null);
    const refused = desk.send("idle-codex");
    assert.equal((await desk.over("idle-codex", refused)).failure?.class, "usage_limit");

    // Switch to measured only BEFORE the delayed shell update reports the failure to Broam.
    await serving.change("workspace.hold", { workspace, held: false });
    serving.box.listTakes = () => 0;

    // Even though blockers() returned empty reasons when the refusal arrived, the overview shows needs-person with codex/7d!
    await until(async () => (await broam.held()).some(({ thread, state }) => thread.thread === "idle-codex" && state === "needs-person"));
    const [stuck] = await broam.held();
    assert.deepEqual({ thread: stuck!.thread.thread, state: stuck!.state, pool: stuck!.pool.id, provider: stuck!.pool.provider, reasons: stuck!.reasons, reopens: stuck!.reopens }, { thread: "idle-codex", state: "needs-person", pool: "codex/7d", provider: "codex", reasons: [], reopens: null });
  }));

  test("a crash between committing workspace.remove and cleaning up in memory and Xolotl leaves nothing behind after restart and stays undoable", Holding.with(async (broam, desk) => {
    const { serving } = broam;
    const workspace = serving.box.id;
    const own = ({ budgets }: Division, id: string): Slice => budgets.find((budget) => budget.id === id)!.pools[0]!.own;
    const billing = async (): Promise<Slice> => own((await serving.person("overview", {})).division, "billing");
    await until(async () => (await serving.broam.look(), own((await serving.person("overview", {})).division, "storefront").used > 25));

    const other = await broam.another("other-box");
    other.box.setThread({ id: "old-b", project: "shop", ranAt: serving.clock.now, conversations: [{ driver: "claudeAgent", id: "old-b" }] });
    await serving.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace }] });
    await serving.change("budget.add", { budget: { name: "Billing", product: null, share: 10, covers: [{ kind: "workspace", workspace: other.box.id }] } });
    await serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: null, share: 25 }] });
    await until(async () => (await serving.broam.look(), (await billing()).used > 11));

    // Billing has a held thread waiting for the turn to borrow; primary workspace has a running loan turn AND a held thread on hold in Xolotl.
    other.desk.open("waits-other", "claude-code");
    assert.equal((await other.desk.over("waits-other", other.desk.send("waits-other"))).failure?.class, "usage_limit");
    await broam.isHeld("waits-other");

    desk.open("loan-run", "claude-code");
    const running = desk.send("loan-run", { requests: [20, 20, 20], tool: 6000 });
    await until(() => desk.run("loan-run", running).hasWorked === true);
    await serving.broam.look();

    // Put an idle Codex thread of the primary workspace on hold in Xolotl as well (under a closed cap or closed codex budget).
    desk.open("held-codex", "codex");
    await desk.over("held-codex", desk.send("held-codex"));
    await serving.change("shares.save", { changes: [{ target: { kind: "budget", budget: "storefront" }, pool: "codex/7d", share: 0 }] });
    await until(() => broam.isOnHold("held-codex", "codex"));
    const codexSession = sessionDigest("codex", desk.conversation("held-codex"));

    // Halt Broam (leaving Xolotl's hold and turns.db's hold & claim intact), commit workspace.remove directly to broam.db, and start Broam again.
    await serving.halt();
    const removeId = randomUUID();
    const store = new Store(serving.dataDir());
    try {
      const budgets = new Budgets(store);
      const labels = new Labels(store, () => budgets.now().covers, () => serving.clock.now);
      const changes = new Changes(store, { isSound: () => true, follow: (change) => labels.follow(change, false), nextReset: () => null, lastWeekEnd: () => 0, isChangedSince: () => false }, () => serving.clock.now);
      const found = store.workspaces().find(({ id }) => id === workspace)!;
      changes.make(removeId, "workspace.remove", { issuer: "https://id.example.com", subject: "1", name: "Ana" }, () => {
        const settings = budgets.settingsFor(withoutWorkspace(budgets.now(), workspace));
        settings.set(WORKSPACE_REMOVED(workspace), { at: serving.clock.now, clients: found.clients });
        settings.set(WORKSPACE_HELD(workspace), null);
        return { settings };
      });
    } finally {
      store.close();
    }
    // Re-arm the hold in Xolotl as if Broam had been killed abruptly without stop().
    serving.xolotl.holds.held.push(codexSession);

    await serving.restart();
    await until(() => !serving.xolotl.holds.held.includes(codexSession));
    await until(() => other.box.connected === 1);
    await until(async () => (await serving.broam.look(), (await billing()).state === "open"));
    await until(() => other.desk.runs("waits-other").length === 2 && other.desk.story("waits-other").at(-1) === "completed");
    assert.deepEqual((await serving.person("overview", {})).workspaces.map(({ id }) => id), [other.box.id]);

    // Undo still restores the primary workspace cleanly after the crash recovery!
    await serving.change("change.undo", { undo: removeId });
    assert.deepEqual((await serving.person("overview", {})).workspaces.map(({ id }) => id).sort(), [workspace, other.box.id].sort());
    await until(() => serving.box.connected === 1);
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
    assert.deepEqual([after["work-types"].map((one) => one["work-type"]), after.operators.map(({ operator }) => operator)], [["building", "dependency-updates", "orchestration", "review"], ["ana"]]);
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

    // Case 3: covering budget was removed in between -> undo refused because a newer change wrote its covers.
    await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: broam.box.id }] });
    const r3 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r3);
    await broam.change("budget.remove", { budget: "storefront" });
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r3 })).refused, { code: "cannot-undo", message: "Something newer changed the same." });

    // Case 4: week ends -> undo refused.
    await broam.join();
    broam.clock.now = MONDAY + WEEK - 2 * MINUTE;
    const r4 = randomUUID();
    const answer = await broam.change("workspace.remove", { workspace: broam.box.id }, r4);
    assert.equal(answer["undo-until"], "2027-03-08T09:00:00Z");
    broam.clock.now = MONDAY + WEEK + MINUTE;
    assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r4 })).refused, { code: "cannot-undo", message: "A week in which this was changed is over." });
  }));

  test("mid-interval removal keeps pre-removal charges with their budget (open and settled), blocks later whole-period covers, and undo lifts the boundary", serving(async (broam) => {
    await broam.thread("one");
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "workspace", workspace: broam.box.id }] } satisfies NewBudget });
    await broam.work(MONDAY + DAY, { one: 0.5 });
    near(used((await broam.person("overview", {})).division)["storefront"], 12);

    // Log usage inside [MONDAY+DAY, MONDAY+DAY+5m), then remove mid-interval at +2m.
    const slot = MONDAY + DAY;
    broam.xolotl.log.push({ at: slot + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 40 });
    broam.clock.now = slot + 2 * MINUTE;
    const r1 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r1);
    broam.read(16, slot + INTERVAL - 1);
    broam.clock.now = slot + INTERVAL;
    await broam.broam.look();
    // Pre-removal interval stays in Storefront (12 + 4 = 16), NOT unjoined!
    near(used((await broam.person("overview", {})).division)["storefront"], 16);
    assert.deepEqual((await broam.person("overview", {})).unjoined, []);

    // Next interval [slot+5m, slot+10m) is measured as unjoined!
    broam.xolotl.log.push({ at: slot + INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 40 });
    broam.read(20, slot + 2 * INTERVAL - 1);
    broam.clock.now = slot + 2 * INTERVAL;
    await broam.broam.look();
    const afterNext = await broam.person("overview", {});
    near(used(afterNext.division)["storefront"], 16);
    near(used(afterNext.division)["unassigned"], 4);
    near(afterNext.unjoined[0]!.used[0]!.used, 4);

    // Rejoin same server and add a whole-period cover for Billing: pre-removal charges stay in Storefront!
    await broam.join();
    await broam.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [{ kind: "workspace", workspace: broam.box.id }] } satisfies NewBudget });
    broam.xolotl.log.push({ at: slot + 2 * INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 40 });
    broam.read(24, slot + 3 * INTERVAL - 1);
    broam.clock.now = slot + 3 * INTERVAL;
    await broam.broam.look();
    const afterRejoin = await broam.person("overview", {});
    near(used(afterRejoin.division)["storefront"], 16);
    // Both post-removal intervals (rejoined key took over open unjoined + new interval) are NOT pulled behind removal into Storefront!
    near(used(afterRejoin.division)["billing"], 8);

    // Settle the week and confirm the settled period keeps Storefront's 16% and Billing's 8%!
    broam.clock.now = MONDAY + WEEK + 2 * INTERVAL;
    broam.read(0, MONDAY + WEEK + MINUTE);
    await broam.broam.look();
    const [settled] = broam.settled();
    const byOwner = new Map<string | null, number>();
    for (const charge of settled!.charges) byOwner.set(charge.owner, (byOwner.get(charge.owner) ?? 0) + charge.percent);
    near(byOwner.get("storefront"), 16);
    near(byOwner.get("billing"), 8);

    // Now verify undo lifts the removal boundary in the new week!
    const w2 = MONDAY + WEEK + 3 * INTERVAL;
    broam.clock.now = w2;
    broam.xolotl.log.push({ at: w2 + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 40 });
    broam.clock.now = w2 + 2 * MINUTE;
    const r2 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r2);
    broam.read(4, w2 + INTERVAL - 1);
    broam.clock.now = w2 + INTERVAL;
    await broam.broam.look();
    near(used((await broam.person("overview", {})).division)["billing"], 4);

    // Undo r2 and then move workspace to Storefront for the whole week -> w2 moves to Storefront because the boundary was lifted!
    await broam.change("change.undo", { undo: r2 });
    await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: broam.box.id }] });
    near(used((await broam.person("overview", {})).division)["storefront"], 4);
    near(used((await broam.person("overview", {})).division)["billing"], 0);
  }));

  test("an unregistered client key for a known conversation keeps its pre-removal charges (open and settled) and becomes unjoined after the removal interval", serving(async (broam) => {
    broam.xolotl.keys.set("xol_extra", "agents/extra");
    broam.read(0, MONDAY);
    await broam.broam.look();
    await broam.thread("one");
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    // Let Broam learn the conversation of `one` through its hook while its coding agent uses an unregistered client key.
    await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "one", thread: "one", "waits-for": 2000 });
    await broam.broam.look();

    // Record usage via unregistered key `agents/extra` for known conversation `one`.
    const slot = MONDAY + DAY;
    broam.xolotl.log.push({ at: slot - INTERVAL + MINUTE, client: "agents/extra", session: sessionDigest("claude-code", "one"), price: 60 });
    broam.xolotl.log.push({ at: slot + MINUTE, client: "agents/extra", session: sessionDigest("claude-code", "one"), price: 40 });
    broam.read(6, slot - MINUTE);
    broam.clock.now = slot + 2 * MINUTE;
    await broam.broam.look();
    // Before removal: pre-slot usage is in Storefront.
    near(used((await broam.person("overview", {})).division)["storefront"], 6);

    // Remove mid-interval at slot + 2m: both slot-5m and slot stay in Storefront!
    const r1 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r1);
    broam.read(10, slot + INTERVAL - 1);
    broam.clock.now = slot + INTERVAL;
    await broam.broam.look();
    const after = await broam.person("overview", {});
    near(used(after.division)["storefront"], 10);
    assert.deepEqual(after.unjoined, []);

    // Next interval on the same unregistered key & conversation is measured as unjoined!
    broam.xolotl.log.push({ at: slot + INTERVAL + MINUTE, client: "agents/extra", session: sessionDigest("claude-code", "one"), price: 50 });
    broam.read(15, slot + 2 * INTERVAL - 1);
    broam.clock.now = slot + 2 * INTERVAL;
    await broam.broam.look();
    const next = await broam.person("overview", {});
    near(used(next.division)["storefront"], 10);
    near(used(next.division)["unassigned"], 5);
    assert.deepEqual(next.unjoined.map(({ "client-id": id }) => id), ["agents/extra"]);
    near(next.unjoined[0]!.used[0]!.used, 5);

    // Settle the week: 10% stays in Storefront and 5% stays unjoined (owner null)!
    broam.clock.now = MONDAY + WEEK + 2 * INTERVAL;
    broam.read(0, MONDAY + WEEK + MINUTE);
    await broam.broam.look();
    const [settled] = broam.settled();
    const byOwner = new Map<string | null, number>();
    for (const charge of settled!.charges) byOwner.set(charge.owner, (byOwner.get(charge.owner) ?? 0) + charge.percent);
    near(byOwner.get("storefront"), 10);
    near(byOwner.get(null), 5);
  }));

  test("undo of workspace.remove checks pending join keys and whole budget cover lists before writing anything", serving(async (broam) => {
    broam.xolotl.keys.set("xol_pending", "agents/pending");
    broam.xolotl.keys.set("xol_other", "agents/other");
    const second = await new T3CodeStandIn("second-box").start();
    try {
      await broam.join(second, "xol_other");
      await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "workspace", workspace: broam.box.id }, { kind: "workspace", workspace: second.id }] } satisfies NewBudget });

      // Finding 4: primary workspace re-joins with `agents/pending` (token unused), is removed, and another server takes `agents/pending`.
      await broam.join(broam.box, "xol_pending");
      const r1 = randomUUID();
      await broam.change("workspace.remove", { workspace: broam.box.id }, r1);
      const third = await new T3CodeStandIn("third-box").start();
      try {
        await broam.join(third, "xol_pending");
        assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r1 })).refused, { code: "cannot-undo", message: "It does not fit any more. Something newer took what it would need." });
        assert.deepEqual((await broam.person("overview", {})).workspaces.map(({ id }) => id).sort(), [second.id, third.id].sort());
        await broam.change("workspace.remove", { workspace: third.id });
      } finally {
        await third.stop();
      }

      // Finding 5 (empty save): remove primary workspace from a two-workspace budget, then save Storefront with empty covers -> undo refused!
      await broam.join();
      await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: broam.box.id }, { kind: "workspace", workspace: second.id }] });
      const r2 = randomUUID();
      await broam.change("workspace.remove", { workspace: broam.box.id }, r2);
      await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [] });
      assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r2 })).refused, { code: "cannot-undo", message: "Something newer changed the same." });
      assert.deepEqual((await broam.person("overview", {})).workspaces.map(({ id }) => id), [second.id]);
      assert.equal((await broam.person("overview", {})).workspaces[0]!["covered-by"], null);

      // Finding 5 (no-op save): saving Storefront with the exact same cover list [second] also refuses undo!
      await broam.join();
      await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: broam.box.id }, { kind: "workspace", workspace: second.id }] });
      const r3 = randomUUID();
      await broam.change("workspace.remove", { workspace: broam.box.id }, r3);
      await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "workspace", workspace: second.id }] });
      assert.deepEqual((await broam.asked("change.undo", { "change-id": randomUUID(), undo: r3 })).refused, { code: "cannot-undo", message: "Something newer changed the same." });
      assert.deepEqual((await broam.person("overview", {})).workspaces.map(({ id }) => id), [second.id]);
    } finally {
      await second.stop();
    }
  }));

  test("removing a workspace while its T3 Code session renewal is in flight leaves nothing behind after expiry and still undoes cleanly", serving(async (broam) => {
    // Re-join with a short-lived session so the next check triggers automatic DPoP session renewal.
    broam.box.expiresIn = 1;
    const joined = await broam.join();
    broam.token = joined.token;
    await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "activate-short", "waits-for": 2000, trial: true });
    await until(() => broam.box.connected === 1);

    // Pause /oauth/token right AFTER T3 Code rotated the old session away and BEFORE Broam receives the new token.
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    broam.box.onRenew = async () => {
      reached.resolve();
      await release.promise;
    };
    const looking = broam.broam.look();
    await reached.promise;

    // Remove the workspace while the renewal is paused in flight, then let the renewal finish!
    const r1 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r1);
    release.resolve();
    await looking;
    await until(() => broam.box.connected === 0);
    assert.deepEqual((await broam.person("overview", {})).workspaces, []);

    // Undo restores the workspace using the RENEWED session (the old one was already deleted by T3 Code!).
    broam.box.onRenew = () => undefined;
    broam.box.expiresIn = 3600;
    await broam.change("change.undo", { undo: r1 });
    await until(() => broam.box.connected === 1);
    broam.box.setThread({ id: "after-undo", project: "shop", ranAt: broam.clock.now });
    await until(async () => (await broam.person("threads", { threads: [{ workspace: broam.box.id, thread: "after-undo" }] })).threads.length === 1);
    assert.equal((await broam.person("overview", {})).workspaces[0]!["unreachable-since"], null);

    // Remove again without undoing: after 10 minutes nothing of the session is left behind.
    const r2 = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, r2);
    broam.clock.now += 10 * MINUTE + 1;
    await broam.broam.look();
    assert.equal(broam.sessionsOf(broam.box.id), 0);
  }));

  test("undoing a thread-group cover after workspace removal leaves the removed workspace's earlier charges in that budget, open and settled", serving(async (broam) => {
    broam.read(0, MONDAY);
    await broam.broam.look();
    broam.box.setThread({ id: "grouped", project: "shop", group: { id: "g-checkout", name: "Checkout" }, ranAt: broam.clock.now, conversations: [{ driver: "claudeAgent", id: "grouped" }] });
    await broam.broam.look();

    const addGroupId = randomUUID();
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "thread-group", "thread-group": "g-checkout" }] } satisfies NewBudget }, addGroupId);
    const slot = MONDAY + DAY;
    broam.xolotl.log.push({ at: slot - INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "grouped"), price: 60 });
    broam.xolotl.log.push({ at: slot + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "grouped"), price: 40 });
    broam.read(6, slot - MINUTE);
    broam.clock.now = slot + 2 * MINUTE;
    await broam.broam.look();
    near(used((await broam.person("overview", {})).division)["storefront"], 6);

    // Edit Storefront to add the thread-group cover cleanly inside the undo window, then remove the workspace, then undo the group-cover edit!
    const clearId = randomUUID();
    await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [] }, clearId);
    const groupEditId = randomUUID();
    await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "thread-group", "thread-group": "g-checkout" }] }, groupEditId);
    near(used((await broam.person("overview", {})).division)["storefront"], 6);

    // Remove the workspace mid-interval, then immediately undo the thread-group cover BEFORE the removal interval closes!
    const removeId = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, removeId);
    await broam.change("change.undo", { undo: groupEditId });
    near(used((await broam.person("overview", {})).division)["storefront"], 6);

    // Undoing the removal lifts the cutoff, so the undone thread-group cover now takes effect on those charges.
    await broam.change("change.undo", { undo: removeId });
    near(used((await broam.person("overview", {})).division)["storefront"], 0);

    // Re-add the thread-group cover, remove the workspace again, and undo the cover edit without undoing the removal.
    const groupEditId2 = randomUUID();
    await broam.change("budget.edit", { budget: "storefront", name: "Storefront", covers: [{ kind: "thread-group", "thread-group": "g-checkout" }] }, groupEditId2);
    near(used((await broam.person("overview", {})).division)["storefront"], 6);
    await broam.change("workspace.remove", { workspace: broam.box.id });
    await broam.change("change.undo", { undo: groupEditId2 });
    near(used((await broam.person("overview", {})).division)["storefront"], 6);

    // Close the removal interval: both the earlier interval (6%) and the removal interval (4%) stay in Storefront!
    broam.read(10, slot + INTERVAL - 1);
    broam.clock.now = slot + INTERVAL;
    await broam.broam.look();
    near(used((await broam.person("overview", {})).division)["storefront"], 10);

    // Settle the week: 10% stays in Storefront!
    broam.clock.now = MONDAY + WEEK + 2 * INTERVAL;
    broam.read(0, MONDAY + WEEK + MINUTE);
    await broam.broam.look();
    const [settled] = broam.settled();
    const byOwner = new Map<string | null, number>();
    for (const charge of settled!.charges) byOwner.set(charge.owner, (byOwner.get(charge.owner) ?? 0) + charge.percent);
    near(byOwner.get("storefront"), 10);
  }));

  test("undoing a thread-group cover before workspace removal in the same second does not resurrect the undone cover, open or settled", serving(async (broam) => {
    broam.read(0, MONDAY);
    await broam.broam.look();
    broam.box.setThread({ id: "grouped", project: "shop", group: { id: "g-checkout", name: "Checkout" }, ranAt: broam.clock.now, conversations: [{ driver: "claudeAgent", id: "grouped" }] });
    await broam.broam.look();

    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    await broam.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [] } satisfies NewBudget });

    const slot = MONDAY + DAY;
    broam.xolotl.log.push({ at: slot - INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "grouped"), price: 60 });
    broam.xolotl.log.push({ at: slot + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "grouped"), price: 40 });
    broam.read(6, slot - MINUTE);
    broam.clock.now = slot + 2 * MINUTE;
    await broam.broam.look();
    const groupEditId = randomUUID();
    await broam.change("budget.edit", { budget: "billing", name: "Billing", covers: [{ kind: "thread-group", "thread-group": "g-checkout" }] }, groupEditId);
    near(used((await broam.person("overview", {})).division)["billing"], 6);

    // Undo the group cover FIRST, then remove the workspace in the EXACT SAME SECOND (broam.clock.now unchanged)!
    await broam.change("change.undo", { undo: groupEditId });
    near(used((await broam.person("overview", {})).division)["storefront"], 6);
    near(used((await broam.person("overview", {})).division)["billing"], 0);
    await broam.change("workspace.remove", { workspace: broam.box.id });
    near(used((await broam.person("overview", {})).division)["storefront"], 6);
    near(used((await broam.person("overview", {})).division)["billing"], 0);

    // Close the removal interval: all 10% stays in Storefront and Billing stays 0.
    broam.read(10, slot + INTERVAL - 1);
    broam.clock.now = slot + INTERVAL;
    await broam.broam.look();
    near(used((await broam.person("overview", {})).division)["storefront"], 10);
    near(used((await broam.person("overview", {})).division)["billing"], 0);

    // Settle the week: 10% stays in Storefront and Billing stays 0.
    broam.clock.now = MONDAY + WEEK + 2 * INTERVAL;
    broam.read(0, MONDAY + WEEK + MINUTE);
    await broam.broam.look();
    const [settled] = broam.settled();
    const byOwner = new Map<string | null, number>();
    for (const charge of settled!.charges) byOwner.set(charge.owner, (byOwner.get(charge.owner) ?? 0) + charge.percent);
    near(byOwner.get("storefront"), 10);
    assert.equal(byOwner.get("billing") ?? 0, 0);
  }));

  test("registering a formerly unregistered key on another workspace after removal leaves the removed workspace's earlier charges in its original budget", serving(async (broam) => {
    broam.xolotl.keys.set("xol_shared", "agents/shared");
    broam.read(0, MONDAY);
    await broam.broam.look();
    await broam.thread("one");
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 40, covers: [{ kind: "project", workspace: broam.box.id, project: "shop" }] } satisfies NewBudget });
    await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "one", thread: "one", "waits-for": 2000 });
    await broam.broam.look();

    const slot = MONDAY + DAY;
    broam.xolotl.log.push({ at: slot - INTERVAL + MINUTE, client: "agents/shared", session: sessionDigest("claude-code", "one"), price: 60 });
    broam.xolotl.log.push({ at: slot + MINUTE, client: "agents/shared", session: sessionDigest("claude-code", "one"), price: 40 });
    broam.read(6, slot - MINUTE);
    broam.clock.now = slot + 2 * MINUTE;
    await broam.broam.look();
    near(used((await broam.person("overview", {})).division)["storefront"], 6);

    // Remove the workspace mid-interval, then close the removal interval.
    await broam.change("workspace.remove", { workspace: broam.box.id });
    broam.read(10, slot + INTERVAL - 1);
    broam.clock.now = slot + INTERVAL;
    await broam.broam.look();
    near(used((await broam.person("overview", {})).division)["storefront"], 10);

    // Another server now joins with `agents/shared` and gets its own budget `Billing`, and uses `agents/shared` in the next interval.
    const other = await new T3CodeStandIn("other-box").start();
    try {
      await broam.join(other, "xol_shared");
      await broam.change("budget.add", { budget: { name: "Billing", product: null, share: 30, covers: [{ kind: "workspace", workspace: other.id }] } satisfies NewBudget });
      broam.xolotl.log.push({ at: slot + INTERVAL + MINUTE, client: "agents/shared", session: sessionDigest("claude-code", "one"), price: 50 });
      broam.read(15, slot + 2 * INTERVAL - 1);
      broam.clock.now = slot + 2 * INTERVAL;
      await broam.broam.look();
      const open = used((await broam.person("overview", {})).division);
      near(open["storefront"], 10);
      near(open["billing"], 5);

      // Settle the week: 10% stays in Storefront and 5% stays in Billing!
      broam.clock.now = MONDAY + WEEK + 2 * INTERVAL;
      broam.read(0, MONDAY + WEEK + MINUTE);
      await broam.broam.look();
      const [settled] = broam.settled();
      const byOwner = new Map<string | null, number>();
      for (const charge of settled!.charges) byOwner.set(charge.owner, (byOwner.get(charge.owner) ?? 0) + charge.percent);
      near(byOwner.get("storefront"), 10);
      near(byOwner.get("billing"), 5);
    } finally {
      await other.stop();
    }
  }));

  test("removing a workspace ends its overrides for good, keeps what overrides paid in the week, and undoing restores them with prior use", serving(async (broam) => {
    broam.read(0, MONDAY);
    await broam.broam.look();
    broam.box.setThread({ id: "parent", project: "shop", ranAt: broam.clock.now, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversations: [{ driver: "claudeAgent", id: "parent" }] });
    broam.box.setThread({ id: "child", project: "shop", parent: "parent", ranAt: broam.clock.now, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversations: [{ driver: "claudeAgent", id: "child" }] });
    await broam.broam.look();
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "workspace", workspace: broam.box.id }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "unassigned", lends: false });

    // Spend Storefront's 10% share so turns are blocked.
    const t0 = MONDAY + DAY;
    broam.xolotl.log.push({ at: t0 - INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "parent"), price: 100 });
    broam.read(10, t0 - MINUTE);
    broam.clock.now = t0;
    await broam.broam.look();
    assert.ok((await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "parent" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked !== null);

    // Grant a 5% override on parent and spend 2% on its child thread.
    const pressId = randomUUID();
    const granted = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "parent" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5 }, pressId);
    const ovId = granted.override.id;
    assert.equal((await broam.person("overview", {})).overrides.map(({ id }) => id).includes(ovId), true);
    broam.xolotl.log.push({ at: t0 + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "child"), price: 20 });
    broam.read(12, t0 + INTERVAL - 1);
    broam.clock.now = t0 + INTERVAL + MINUTE;
    await broam.broam.look();
    assert.equal((await broam.person("overview", {})).overrides.find(({ id }) => id === ovId)?.pools[0]?.used, 2);

    // Remove the workspace: override ends immediately (not shown, cannot withdraw, turn.check/thread unblocked via blockersOf),
    // and resending the same grant press does not re-open it.
    const removeId = randomUUID();
    await broam.change("workspace.remove", { workspace: broam.box.id }, removeId);
    assert.deepEqual((await broam.person("overview", {})).overrides, []);
    assert.deepEqual((await broam.person("thread", { thread: { workspace: broam.box.id, thread: "parent" } })).overrides, []);
    assert.equal((await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "parent" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked, null);
    assert.equal((await broam.person("thread", { thread: { workspace: broam.box.id, thread: "parent" } })).blocked, null);
    await assert.rejects(() => broam.change("override.withdraw", { override: ovId }), /no longer open|not-found/u);
    await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "parent" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5 }, pressId);
    assert.deepEqual((await broam.person("overview", {})).overrides, [], "retrying the earlier press does not re-open an ended override");

    // Undo the removal: the override returns open with its 2% prior use (3% left) and covers child again.
    await broam.change("change.undo", { undo: removeId });
    const restored = (await broam.person("overview", {})).overrides.find(({ id }) => id === ovId);
    assert.equal(restored?.state, "open");
    assert.equal(restored?.pools[0]?.used, 2);
    const childAnswer = (await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "child", thread: "child", "waits-for": 2000 })) as { action: string; note?: string };
    assert.equal(childAnswer.action, "begin");
    assert.match(childAnswer.note ?? "", /About 3% of that is left/u);

    // Remove again and rejoin (instead of undo): pre-removal override stays ended for good, while a new override works.
    await broam.change("workspace.remove", { workspace: broam.box.id });
    broam.clock.now += INTERVAL;
    await broam.join(broam.box, "xol_box");
    assert.deepEqual((await broam.person("overview", {})).overrides, [], "rejoining never resurrects a pre-removal override");
    const fresh = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "parent" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1 });
    assert.deepEqual((await broam.person("overview", {})).overrides.map(({ id }) => id), [fresh.override.id]);

    // Settle the week: what the pre-removal override paid (2%) stays recorded on Storefront's settled charges!
    broam.clock.now = MONDAY + WEEK + 2 * INTERVAL;
    broam.read(0, MONDAY + WEEK + MINUTE);
    await broam.broam.look();
    const [settled] = broam.settled();
    const storefront = settled!.charges.filter(({ owner }) => owner === "storefront");
    near(storefront.reduce((sum, { percent }) => sum + percent, 0), 12);
    near(storefront.reduce((sum, { paid = 0 }) => sum + paid, 0), 2);
  }));

  test("same-second override grant, second press, workspace removal, and post-rejoin grant are ordered by sequence number", serving(async (broam) => {
    broam.read(0, MONDAY);
    await broam.broam.look();
    await broam.thread("one");
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "workspace", workspace: broam.box.id }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "unassigned", lends: false });
    broam.clock.now = MONDAY + DAY;
    broam.xolotl.log.push({ at: MONDAY + DAY - INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 100 });
    broam.read(10, MONDAY + DAY - MINUTE);
    await broam.broam.look();

    // Two grants in the exact same second: overview orders the newer press first by sequence number.
    const first = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 2 });
    const second = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 3 });
    assert.deepEqual((await broam.person("overview", {})).overrides.map(({ id }) => id), [second.override.id, first.override.id]);

    // Remove the workspace in the exact same second: both overrides end immediately.
    await broam.change("workspace.remove", { workspace: broam.box.id });
    assert.deepEqual((await broam.person("overview", {})).overrides, []);

    // Rejoin and grant a third override in the exact same second: the third override stays open, while the first two stay ended.
    await broam.join(broam.box, "xol_box");
    const third = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 1 });
    assert.deepEqual((await broam.person("overview", {})).overrides.map(({ id }) => id), [third.override.id]);
  }));

  test("workspace.hold measured-only unblocks via blockersOf across hook, turn.check, and thread while an active override still pays for its charges", serving(async (broam) => {
    broam.read(0, MONDAY);
    await broam.broam.look();
    broam.box.setThread({ id: "one", project: "shop", ranAt: broam.clock.now, model: { instance: "claudeAgent", model: "claude-opus-5-6" }, conversations: [{ driver: "claudeAgent", id: "one" }] });
    await broam.broam.look();
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "workspace", workspace: broam.box.id }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "unassigned", lends: false });

    const t0 = MONDAY + DAY;
    broam.xolotl.log.push({ at: t0 - INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 100 });
    broam.read(10, t0 - MINUTE);
    broam.clock.now = t0;
    await broam.broam.look();

    const granted = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 4 });
    // Switch workspace to measured only: hook, turn.check, and thread all agree via blockersOf that nothing blocks.
    await broam.change("workspace.hold", { workspace: broam.box.id, held: false });
    assert.equal((await broam.person("turn.check", { thread: { workspace: broam.box.id, thread: "one" }, project: "shop", "provider-instance": "claudeAgent", model: "claude-opus-5-6" })).blocked, null);
    const view = await broam.person("thread", { thread: { workspace: broam.box.id, thread: "one" } });
    assert.deepEqual([view.state, view.blocked], ["free", null]);
    const hookWhileUnheld = await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "one", thread: "one", "waits-for": 2000 });
    assert.deepEqual(hookWhileUnheld, { action: "begin" });

    // Work done while measured only still draws down the active override first (what-pays-for-a-charge).
    broam.xolotl.log.push({ at: t0 + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 20 });
    broam.read(12, t0 + INTERVAL - 1);
    broam.clock.now = t0 + INTERVAL + MINUTE;
    await broam.broam.look();
    assert.equal((await broam.person("overview", {})).overrides.find(({ id }) => id === granted.override.id)?.pools[0]?.used, 2);

    // Switching back to held sees the remaining 2% on the override.
    await broam.change("workspace.hold", { workspace: broam.box.id, held: true });
    const hookBack = (await broam.automation("POST", "/v1/turns", { "coding-agent": "claude-code", conversation: "one", thread: "one", "waits-for": 2000 })) as { action: string; note?: string };
    assert.match(hookBack.note ?? "", /About 2% of that is left/u);
  }));

  test("retrying an override press that was refused while a workspace was removed grants at the retry time, not the refused time", serving(async (broam) => {
    broam.read(0, MONDAY);
    await broam.broam.look();
    await broam.thread("one");
    await broam.change("budget.add", { budget: { name: "Storefront", product: null, share: 10, covers: [{ kind: "workspace", workspace: broam.box.id }] } satisfies NewBudget });
    await broam.change("lending.save", { budget: "unassigned", lends: false });

    const t0 = MONDAY + DAY;
    broam.xolotl.log.push({ at: t0 - INTERVAL + MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 100 });
    broam.read(10, t0 - MINUTE);
    broam.clock.now = t0;
    await broam.broam.look();

    // Remove the workspace and press override.grant while it is removed: refused, nothing recorded.
    await broam.change("workspace.remove", { workspace: broam.box.id });
    const refusedAt = t0 + MINUTE;
    broam.clock.now = refusedAt;
    const pressId = randomUUID();
    const refused = await broam.asked("override.grant", { "change-id": pressId, thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5 });
    assert.equal(refused.refused?.code, "not-found");

    // Rejoin in the next interval and spend 2% before retrying the press in the interval after that.
    const rejoinSlot = t0 + INTERVAL;
    broam.clock.now = rejoinSlot + MINUTE;
    await broam.join(broam.box, "xol_box");
    broam.xolotl.log.push({ at: rejoinSlot + 2 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 20 });
    broam.read(12, rejoinSlot + INTERVAL - 1);

    // Retry the exact same change-id at retryAt (in the next interval) BEFORE looking, so rejoinSlot is counted late.
    const retrySlot = rejoinSlot + INTERVAL;
    const retryAt = retrySlot + MINUTE;
    broam.clock.now = retryAt;
    const granted = await broam.change("override.grant", { thread: { workspace: broam.box.id, thread: "one" }, "provider-instance": "claudeAgent", model: "claude-opus-5-6", amount: 5 }, pressId);
    assert.equal(granted.override.at, new Date(retryAt * 1000).toISOString().replace(".000Z", "Z"), "override records the retry time, not the earlier refused attempt");

    // Spend 1% in the retry interval, then catch up both intervals at once.
    broam.xolotl.log.push({ at: retrySlot + 2 * MINUTE, client: "agents/build-box", session: sessionDigest("claude-code", "one"), price: 10 });
    broam.read(13, retrySlot + INTERVAL - 1);
    broam.clock.now = retrySlot + INTERVAL + MINUTE;
    await broam.broam.look();

    // Only the retry interval's 1% was paid by the override; the earlier post-rejoin interval's 2% was not paid retroactively.
    assert.equal((await broam.person("overview", {})).overrides.find(({ id }) => id === granted.override.id)?.pools[0]?.used, 1);

    // Settle the week and verify the per-interval paid amounts directly.
    broam.clock.now = MONDAY + WEEK + 2 * INTERVAL;
    broam.read(0, MONDAY + WEEK + MINUTE);
    await broam.broam.look();
    const [settled] = broam.settled();
    const preRetry = settled!.charges.filter(({ interval }) => interval === rejoinSlot);
    const onRetry = settled!.charges.filter(({ interval }) => interval === retrySlot);
    near(preRetry.reduce((sum, { paid = 0 }) => sum + paid, 0), 0);
    near(onRetry.reduce((sum, { paid = 0 }) => sum + paid, 0), 1);
  }));
});
