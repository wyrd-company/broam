import assert from "node:assert/strict";
import { afterEach, beforeEach, suite, test } from "node:test";

import { setOldLimit } from "../../tests/old-limits.ts";
import { asXolotl } from "../../tests/running.ts";
import { MONDAY, told } from "../../tests/told.ts";
import { wired, type Wired } from "../../tests/wired.ts";
import { WEEK, type Limit } from "../pools/types.ts";
import { Store, type Person } from "../store/store.ts";
import { withNewBudget, withShares, type There } from "./budgets.ts";
import { followLabels } from "./from-owners.ts";

const LIMIT = { provider: "claude", account: "claude-1", window: "7d", length: WEEK } as const satisfies Limit;
const PERSON: Person = { issuer: "https://id.example.com", subject: "1", name: "Ana Lee" };
const THERE: There = { pools: new Map([["claude/7d", "Claude"]]), sources: new Set([JSON.stringify(["workspace", "box"])]) };

suite("the budgets of 0.3 beside what the routes of 0.2 change", () => {
  let broam: Wired;
  beforeEach(() => {
    broam = wired(new Store(null), asXolotl(new Map([[LIMIT, told({ from: MONDAY, to: MONDAY + 300, weeks: [{ start: MONDAY }] })]]), () => MONDAY), () => MONDAY);
    broam.store.join({ workspace: "box", name: "build-box", address: "http://box", clients: ["agents/box"], token: "t", session: "{}" }, MONDAY);
  });
  afterEach(() => broam.store.close());

  const add = (id: string, owner: string, share: number, rest: object = {}) => broam.changes.make(id, "budget.add", PERSON, () => ({ settings: broam.budgets.settingsFor(withNewBudget(broam.budgets.now(), { name: owner.split("/").at(-1)!, owner, product: owner.includes("/") ? owner.split("/")[0]! : null, share, covers: [], ...rest }, THERE)), setsLimit: true }));
  const budgets = () => broam.store.books.budgets().map(({ name, kind, status, share }) => [name, kind, status, share]);
  const idOf = (path: string) => broam.store.books.alias(path)?.budget;

  test("a product has what its epics leave it, all of them stand beside each other, and the shares with the reserve are everything", () => {
    add("one", "shop", 50, { covers: [{ kind: "workspace", workspace: "box" }] });
    add("two", "shop/checkout", 20);
    assert.deepEqual(budgets(), [["shop", "ongoing", "active", 30], ["checkout", "epic", "active", 20], ["Unassigned", "system", "active", 40]]);
    assert.deepEqual(broam.store.books.budget(idOf("shop")!)!.rules.workspaces, ["box"]);
    broam.changes.make("three", "shares.save", PERSON, () => ({ settings: broam.budgets.settingsFor(withShares(broam.budgets.now(), [{ target: { kind: "reserve" }, pool: null, share: 15 }], THERE)) }));
    assert.deepEqual(budgets().at(-1), ["Unassigned", "system", "active", 35]);
  });

  test("a budget that goes is closed, and comes back as the same one when its path has a budget again", () => {
    add("one", "shop", 50);
    const id = idOf("shop");
    broam.changes.undo("back", "one", PERSON);
    assert.deepEqual(budgets(), [["shop", "ongoing", "closed", 0], ["Unassigned", "system", "active", 90]]);
    add("again", "shop", 50);
    assert.deepEqual([budgets()[0], idOf("shop")], [["shop", "ongoing", "active", 50], id]);
  });

  test("what a person said of a thread is an operator's choice, what an agent said is what it declares, and an epic without a budget is its product's", () => {
    add("one", "shop", 50);
    broam.store.saveThreads(["by-person", "by-agent"].map((id) => ({ workspace: "box", id, project: "p", title: id, parent: null, group: null, latestRun: null, latestRunAt: null })));
    broam.labels.say("box", "by-person", { owner: "shop/later" }, PERSON);
    broam.labels.say("box", "by-agent", { owner: "shop" }, { workspace: "box" });
    followLabels(broam.store, MONDAY);
    const factsOf = (thread: string) => {
      const { pin, declared } = broam.store.books.factsOf({ workspace: "box", thread });
      return [pin, declared];
    };
    assert.deepEqual([factsOf("by-person"), factsOf("by-agent")], [[idOf("shop"), null], [null, idOf("shop")]]);
    broam.labels.say("box", "by-person", { owner: null }, PERSON);
    followLabels(broam.store, MONDAY, { workspace: "box", thread: "by-person" });
    assert.deepEqual(factsOf("by-person"), [null, null]);
  });

  test("a type of work that has a limit of 0.1 or a budget is on the list", () => {
    setOldLimit(broam.store, MONDAY, "tidying", 5);
    add("one", "updates", 10, { covers: [{ kind: "work-type", "work-type": "dependency-updates" }] });
    const types = broam.store.books.workTypes().map(({ name }) => name);
    assert.ok(types.includes("tidying") && types.includes("dependency-updates"), types.join());
  });
});
