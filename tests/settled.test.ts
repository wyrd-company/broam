import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { withEditedBudget, withNewBudget, withoutOne, withShares, Refused, type Budgeting, type There } from "../src/budgets/budgets.ts";
import type { Source } from "../src/interface/http-api.generated.ts";
import { sourceKey } from "../src/labels/labels.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Limit, type Seconds, type Usage } from "../src/pools/types.ts";
import { Store, type Person, type Place } from "../src/store/store.ts";
import { asXolotl } from "./running.ts";
import { MONDAY, told, used, type Told } from "./told.ts";
import { wired, type Wired } from "./wired.ts";

/** Long enough that what is old is deleted. */
const END = MONDAY + 44 * DAY;
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const ACCOUNTS = ["claude-1", "claude-2"] as const;
const LIMITS = ACCOUNTS.flatMap((account) => [{ provider: "claude", account, window: "7d", length: WEEK }, { provider: "claude", account, window: "5h", length: 5 * HOUR }] as const);
const WORKSPACES = ["one", "two"] as const;
const PROJECTS = ["shop", "docs"] as const;
const THREADS = ["a", "b", "c", "d", "e", "f"] as const;
const SOURCES: readonly Source[] = WORKSPACES.flatMap((workspace) => [{ kind: "workspace", workspace } as const, ...PROJECTS.map((project) => ({ kind: "project", workspace, project }) as const)]).concat([{ kind: "thread-group", "thread-group": "g" }] as never);
const OWNERS = ["shop", "shop/one", "docs", "docs/site"];

/** Six weeks in which every conversation works through two accounts, whose weeks begin inside an interval. */
function sixWeeks(): ReadonlyMap<Limit, Told> {
  const work = (account: string) => (start: Seconds): readonly Usage[] => (start % HOUR === 0 ? [...THREADS, "terminal"].map((session, index) => used(session, 1 + index, { account, client: index % 2 === 0 ? "agents/one" : "agents/two" })) : []);
  return new Map(LIMITS.map((limit, index) => {
    const first = MONDAY - (index + 1) * 7777;
    const weeks = Array.from({ length: Math.ceil((END - first) / limit.length) }, (_, week) => ({ start: first + week * limit.length }));
    return [limit, told({ from: MONDAY, to: END, weeks, work: work(limit.account), takes: () => (limit.length === WEEK ? 150 : 10), length: limit.length, isRead: (at) => at % HOUR < INTERVAL })] as const;
  }));
}

for (const seed of [1, 2]) {
  test(`once a period is settled, nothing that can happen changes a byte of it ${seed}`, async () => {
    let state = seed * 7919;
    const random = (): number => (state = (state * 48271) % 2147483647) / 2147483647;
    const oneOf = <Item>(items: readonly Item[]): Item => items[Math.floor(random() * items.length)]!;
    let now = MONDAY + 3 * HOUR;
    /** The accounts that Xolotl has. */
    let present: readonly string[] = ["claude-1"];
    const source = asXolotl(sixWeeks(), () => now, (account) => present.includes(account));
    const folder = mkdtempSync(join(tmpdir(), "broam-settled-"));
    try {
      let broam: Wired = wired(new Store(folder), source, () => now);
      const there: There = { pools: new Map([["claude/7d", "Claude"]]), sources: new Set(SOURCES.map(sourceKey)) };
      const pass = async (): Promise<void> => {
        await broam.pools.read();
        broam.pools.pass();
        broam.standings.refresh();
      };
      const joined = (): (typeof WORKSPACES)[number][] => WORKSPACES.filter((id) => broam.store.workspaces().some((workspace) => workspace.id === id));
      const undoable: string[] = [];
      const change = (action: string, made: (before: Budgeting) => Budgeting): void => {
        const id = `${action} ${now} ${random()}`;
        broam.changes.make(id, action, PERSON, () => ({ settings: broam.budgets.settingsFor(made(broam.budgets.now())), setsLimit: true }));
        undoable.push(id);
      };
      const covers = (): readonly Source[] => SOURCES.filter(() => random() < 0.3);
      const says = (): Record<string, string | null> => ({ [oneOf(["owner", "work-type", "operator"])]: random() < 0.2 ? null : oneOf(OWNERS) });

      const happenings: Record<string, () => void | Promise<void>> = {
        "a person sets a share": () => change("shares.save", (before) => withShares(before, [{ target: oneOf([{ kind: "reserve" }, { kind: "budget", budget: oneOf(OWNERS) }, { kind: "type-cap", "work-type": "shop" }] as const), pool: random() < 0.3 ? "claude/7d" : null, share: Math.floor(random() * 30) }], there)),
        "a person adds a budget": () => change("budget.add", (before) => withNewBudget(before, { name: "New", owner: oneOf(OWNERS), product: null, share: Math.floor(random() * 20), covers: covers() }, there)),
        "a person changes what a budget covers": () => change("budget.edit", (before) => withEditedBudget(before, oneOf(OWNERS), "Other", covers(), there)),
        "a person takes a budget away": () => change("budget.remove", (before) => withoutOne(before, oneOf(OWNERS))),
        "a person undoes a change": () => void broam.changes.undo(`undo ${now} ${random()}`, undoable.pop() ?? "none", PERSON),
        "somebody labels a thread, also one that nobody has seen": () => broam.labels.say(oneOf(WORKSPACES), oneOf([...THREADS, "unseen"]), says(), PERSON),
        "a person moves the week of a thread": () => broam.labels.movePeriod(oneOf(WORKSPACES), oneOf(THREADS), PERSON),
        "T3 Code reports a thread, for the first time or somewhere else": () => {
          const place: Place = { project: oneOf(PROJECTS), parent: random() < 0.3 ? oneOf(THREADS) : null, group: random() < 0.3 ? "g" : null };
          const [workspace] = [oneOf(joined())];
          if (workspace === undefined) throw new Refused("not-found", "none has joined");
          broam.store.saveThreads([{ workspace, id: oneOf(THREADS), title: "", latestRun: "run", latestRunAt: now, ...place, group: place.group === null ? null : { id: place.group, name: "" } }]);
          broam.labels.follow();
        },
        "a conversation turns out to be a thread's": () => {
          const [workspace, thread] = [oneOf(joined()), oneOf(THREADS)];
          if (!broam.store.threads().some((one) => one.workspace === workspace && one.id === thread)) throw new Refused("not-found", "it is not there");
          broam.store.saveSessions(workspace!, thread, "run", [oneOf([thread, "terminal"])], now);
        },
        "a workspace joins, or joins again with other keys": () => {
          const [workspace, clients] = [oneOf(WORKSPACES), ["agents/one", "agents/two"].filter(() => random() < 0.6)];
          if (broam.store.ownerOf(clients, workspace) !== null) throw new Refused("not-found", "it is taken");
          const token = `${now} ${random()}`;
          broam.store.join({ workspace, name: workspace, address: "http://box", clients, token, session: "{}" }, now);
          broam.store.workspaceOf(token, now);
        },
        "Xolotl has other accounts": async () => {
          present = oneOf([["claude-1"], ["claude-2"], ["claude-1", "claude-2"], []]);
          now += INTERVAL;
          await pass();
        },
        "Broam starts again": async () => {
          broam.store.close();
          broam = wired(new Store(folder), source, () => now);
          broam.labels.follow();
          await pass();
        },
        "time goes by": () => void (now += Math.floor(random() * 2 * DAY)),
        "Broam looks": pass,
      };

      const settled = (): Map<string, string> => new Map(LIMITS.flatMap((limit) => broam.store.periodsOf(limit).map((period) => [`${limit.account} ${limit.window} ${period.end}`, JSON.stringify(period)] as const)));
      let known = settled();
      const happened = new Map<string, number>();
      const purposes = new Set<string>();
      for (let step = 0; now < END - 4 * DAY; step++) {
        const [what, happen] = oneOf(Object.entries(happenings));
        try {
          await happen();
          happened.set(what, (happened.get(what) ?? 0) + 1);
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
        }
        const is = settled();
        for (const [period, row] of known) assert.equal(is.get(period), row, `${period} after step ${step}: ${what}`);
        for (const row of is.values()) for (const { owner } of (JSON.parse(row) as { charges: { owner: string }[] }).charges) purposes.add(owner);
        known = is;
        now += Math.floor(random() * 5 * MINUTE);
      }
      for (const what of Object.keys(happenings)) assert.ok(happened.has(what), `${what} never happened`);
      assert.ok(ACCOUNTS.every((account) => [...known.keys()].some((period) => period.startsWith(`${account} 7d`))), "weeks of both accounts were settled");
      assert.ok(purposes.size >= 4, "what was settled was for many things");
      broam.store.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
}
