import assert from "node:assert/strict";
import { test } from "node:test";

import { reserveLeft } from "../budgets/payments.ts";
import { DAY, HOUR, WEEK, type Seconds } from "../pools/types.ts";
import { saidSince } from "./estimates.ts";
import type { KnownWorkspace } from "./environments.ts";
import { downSinceOf, notificationList, type Known } from "./notifications.ts";

const NOW = Date.parse("2027-03-07T10:00:00Z") / 1000;
const NOTHING: Known = { now: NOW, caller: "k", revision: 4, xolotlSilentSince: null, address: "https://broam.example.com", heldResets: [], downSince: () => NOW - HOUR, workspaces: [], missedResets: [], oldLimits: [], planned: [] };
const at = (time: Seconds): string => new Date(time * 1000).toISOString().replace(".000", "");
const agent = (rest: object = {}) => ({ instance: "codex", name: "Codex", provider: "codex", state: "not-asking", unasked: 1, since: NOW - HOUR, latest: NOW - HOUR, askedAt: NOW - DAY, ...rest }) as KnownWorkspace["instances"][number];
const box = (id: string, rest: Partial<KnownWorkspace> = {}): KnownWorkspace => ({ id, name: id, address: "", held: true, joinedAt: 0, clients: [], unreachableSince: null, instances: [], drivers: {}, ...rest });
const shown = (known: Partial<Known>): unknown => notificationList({ ...NOTHING, ...known }).notifications.map(({ id, since }) => [id, since]);

test("a held reset that is due is one entry for all that refill the same and expire together", () => {
  const reset = (expiresAt: Seconds | null, refills: readonly string[] | null, due: Known["heldResets"][number]["due"], rest: object = {}) => ({ provider: "claude", expiresAt, count: 1, refills, name: "Fable reset", pools: refills?.map((window) => `claude/${window}`) ?? null, due, ...rest }) as Known["heldResets"][number];
  const soon = NOW + 2 * HOUR;
  const list = notificationList({ ...NOTHING, heldResets: [reset(soon, ["7d-fable"], { because: "expires", claimBy: soon }), reset(soon, ["7d-fable"], { because: "expires", claimBy: soon }), reset(NOW + WEEK, ["7d-fable"], null), reset(null, ["7d", "5h"], { because: "runs-out", claimBy: NOW, pool: "claude/7d", week: 0 }, { name: "Antigravity reset" })] });
  assert.deepEqual(list.notifications.map(({ id, kind, text, since, reset: of }) => [id, kind, text, since, of!.count, of!.because]), [
    [`reset-due:claude:7d-fable:${at(soon)}`, "reset-due", "Claim a Fable reset", at(soon - DAY), 2, "expires"],
    ["reset-due:claude:5h+7d:never", "reset-due", "Claim an Antigravity reset", at(NOW - HOUR), 1, "runs-out"],
  ]);
});

test("a pool is down to its reserve since the first of its latest readings that all show it", () => {
  const readings = [80, 91, 89, 90, 92].map((used, index) => ({ at: NOW - (5 - index) * HOUR, used, resetsAt: NOW + DAY }));
  assert.equal(reserveLeft({ reserve: 10, drawn: 0, used: 92 }), 8, "what is left gets less as the pool is used further");
  assert.equal(downSinceOf({ reserve: 10 }, 0, readings, NOW), NOW - 2 * HOUR);
  assert.equal(downSinceOf({ reserve: 10 }, 0, [...readings, { at: NOW, used: 97, resetsAt: NOW + DAY }], NOW), NOW - 2 * HOUR, "and since when it is so stays");
  assert.equal(downSinceOf({ reserve: 10 }, 2, readings, NOW), NOW - HOUR, "2 points were drawn");
  assert.equal(downSinceOf({ reserve: 7 }, 0, readings, NOW), NOW, "only measured work shows it");
});

test("an agent that let a turn go is an entry within a day or from the second turn on, where budgets hold and somebody can repair it", () => {
  const cases: readonly (readonly [string, KnownWorkspace, boolean])[] = [
    ["a turn in the last day", box("a", { instances: [agent()] }), true],
    ["one turn long ago", box("a", { instances: [agent({ since: NOW - 2 * DAY, latest: NOW - 2 * DAY })] }), false],
    ["two turns long ago", box("a", { instances: [agent({ unasked: 2, since: NOW - 3 * DAY, latest: NOW - 2 * DAY })] }), true],
    ["one that asks", box("a", { instances: [agent({ state: "holding", unasked: 0, since: null, latest: null })] }), false],
    ["an environment that is only measured", box("a", { held: false, instances: [agent()] }), false],
    ["an environment that has been silent for an hour", box("a", { unreachableSince: NOW - HOUR, instances: [agent()] }), true],
  ];
  for (const [what, workspace, isEntry] of cases) assert.equal((shown({ workspaces: [workspace] }) as unknown[]).length, isEntry ? 1 : 0, what);
  assert.deepEqual(shown({ workspaces: [box("a", { unreachableSince: NOW - DAY, instances: [agent()] }), box("b", { unreachableSince: NOW - DAY + 1 })] }), [["environment-away:a", at(NOW - DAY)]], "an environment after a day, in the place of its agents");
});

test("they stand by kind and then the oldest first, what is left out is counted, and every kind has what it is about", () => {
  const epic = (owner: string, since: Seconds) => ({ epic: { owner, name: owner, estimate: null }, since });
  const limit = { "work-type": "review", name: "Review", share: null, exceptions: [{ pool: "codex/7d", share: 20 }] };
  const known: Partial<Known> = {
    planned: [epic("a/new", NOW - 1), epic("a/old", NOW - 2)],
    oldLimits: [{ limit: { ...limit, share: 3 }, since: NOW }, { limit: { ...limit, "work-type": "building", name: "Building" }, since: NOW }],
    missedResets: [{ pool: { id: "codex/7d", provider: "codex", name: "Codex" }, expectedAt: NOW - 3 * HOUR, resetsAt: NOW + DAY, since: NOW - HOUR }],
  };
  const list = notificationList({ ...NOTHING, ...known });
  assert.deepEqual(list.notifications.map(({ id, text }) => [id, text]), [["reset-missed:codex/7d", "The Codex reset did not come"], ["old-limit:building", "Building is still limited on some providers"], ["old-limit:review", "Review is still limited to 3%"], ["epic-planned:a/old", "a/old is planned and has no budget"], ["epic-planned:a/new", "a/new is planned and has no budget"]]);
  const many = notificationList({ ...NOTHING, planned: Array.from({ length: 250 }, (_, index) => epic(`a/${index}`, NOW - index)) });
  assert.deepEqual([many.notifications.length, many.more, many.notifications[0]!.id], [200, 50, "epic-planned:a/249"]);
});

test("an estimate that took the place of another began with the first of them, and not with one that was taken away", () => {
  const since = (...all: (readonly [Seconds, Seconds | null])[]): Seconds => saidSince(all.map(([from, goneAt]) => ({ at: from, goneAt })));
  assert.deepEqual([since([5, null]), since([1, 5], [5, 9], [9, null]), since([1, 5], [7, null])], [5, 1, 7]);
});
