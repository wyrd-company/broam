import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { boundsOf, budgetFor, epicsOf, isWhole, productOf, RESERVE, reserveOn, shareOf, shareOn, sharesOf, sliceOn, UNASSIGNED, UNDIVIDED, withBudget, withoutBudget, withShare, type Divided, type Division, type OutOfBounds, type Target } from "./division.ts";

const CLAUDE = "claude/7d";
const CODEX = "codex/7d";
const GEMINI = "antigravity/gemini-weekly";
const POOLS = [CLAUDE, CODEX, GEMINI];
const LATER = "grok/7d";

const budget = (id: string): Target => ({ kind: "budget", budget: id });
const done = (outcome: Divided | OutOfBounds): Division => ("code" in outcome ? assert.fail(JSON.stringify(outcome)) : outcome.division);
const notesOf = (outcome: Divided | OutOfBounds): unknown => ("code" in outcome ? outcome : outcome.notes.map(({ pool, kind, share }) => [pool, kind, share]));
const refusal = (outcome: Divided | OutOfBounds): unknown => ("code" in outcome ? [outcome.code, outcome.limit.share] : "taken");
/** Shares by budget, with those of single pools. */
const divided = (shares: Record<string, readonly [number, Record<string, number>?]>, reserve = 10): Division => ({
  ...UNDIVIDED,
  reserve: { share: reserve, only: new Map() },
  budgets: new Map(Object.entries(shares).map(([id, [share, only = {}]]) => [id, { name: id, share, only: new Map(Object.entries(only)) }])),
});
const week = divided({ storefront: [55, { [GEMINI]: 25 }], "storefront/checkout": [40], billing: [15] });
/** What everybody has of a pool, each beside its epics. */
const total = (division: Division, pool: string | null): number => reserveOn(division, pool) + [UNASSIGNED, ...division.budgets.keys()].reduce((sum, id) => sum + sliceOn(division, id, pool), 0);
const is100 = (division: Division, pool: string | null): void => assert.equal(Math.round(total(division, pool) * 10), 1000, `${pool} adds up to ${total(division, pool)}`);

suite("dividing the week", () => {
  test("every pool adds up to 100, also where a budget differs, and one that comes later is divided like the others", () => {
    for (const pool of [null, ...POOLS, LATER]) is100(week, pool);
    assert.equal(shareOn(week, "storefront", LATER), 55);
    assert.equal(shareOn(week, "storefront/checkout", LATER), 40);
    assert.equal(sliceOn(week, UNASSIGNED, null), 20);
    assert.equal(sliceOn(week, UNASSIGNED, GEMINI), 50);
  });

  test("an epic has the same part of its product where the product differs, rounded down to a whole percent", () => {
    assert.equal(shareOn(week, "storefront/checkout", CLAUDE), 40);
    assert.equal(shareOn(week, "storefront/checkout", GEMINI), 18);
    assert.equal(sliceOn(week, "storefront", GEMINI), 7);
  });

  test("what epics have of their own on a pool is set aside first: 30 x (30 - 20) / (50 - 20) is 10", () => {
    const division = divided({ shop: [50, { [CODEX]: 30 }], "shop/one": [30], "shop/two": [20, { [CODEX]: 20 }] });
    assert.deepEqual([shareOn(division, "shop/one", CODEX), shareOn(division, "shop/two", CODEX), sliceOn(division, "shop", CODEX)], [10, 20, 0]);
  });

  const OWNERS = ["storefront/checkout", "storefront/search", "storefront", "billing/invoices", "docs", "docs/site", null, UNASSIGNED];

  test("an owner's work falls in its own budget, or else its product's, or else Unassigned", () => {
    assert.deepEqual(OWNERS.map((owner) => budgetFor(week, { owner })), ["storefront/checkout", "storefront", "storefront", "billing", UNASSIGNED, UNASSIGNED, UNASSIGNED, UNASSIGNED]);
  });

  test("the work of an owner without a budget falls in the one that covers its type, and what somebody put in Unassigned stays there", () => {
    const division: Division = { ...week, types: new Map([["review", "reviews"]]) };
    assert.deepEqual(OWNERS.map((owner) => budgetFor(division, { owner, "work-type": "review" })), ["storefront/checkout", "storefront", "storefront", "billing", "reviews", "reviews", UNASSIGNED, UNASSIGNED]);
    assert.deepEqual(OWNERS.map((owner) => budgetFor(division, { owner, "work-type": "building" })), OWNERS.map((owner) => budgetFor(week, { owner })));
    // The share of the docs went to Unassigned with what they were charged until then, and those of an epic and its product at two times.
    const ended: Division = { ...division, gone: new Map([["docs", 600], ["shop", 900], ["shop/one", 300]]) };
    assert.deepEqual([["docs", 300], ["docs", 600], ["docs/site", 300], ["docs/site", 600], ["shop/one", 600], ["shop/one", 900]].map(([owner, interval]) => budgetFor(ended, { owner: owner as string, "work-type": "review" }, interval as number)), [UNASSIGNED, "reviews", UNASSIGNED, "reviews", UNASSIGNED, "reviews"]);
    assert.equal(budgetFor(ended, { owner: "docs", "work-type": "review" }), "reviews", "what is done now");
  });

  test("an epic cannot have more than its product has left, and a product no less than its epics have", () => {
    assert.deepEqual(refusal(withShare(week, budget("storefront/checkout"), null, 60)), ["share-too-large", 55]);
    assert.deepEqual(refusal(withShare(week, budget("storefront"), null, 30)), ["share-too-small", 40]);
    assert.deepEqual(refusal(withShare(week, budget("billing"), null, 35.1)), ["share-too-large", 35]);
    assert.deepEqual(refusal(withShare(week, RESERVE, null, 31)), ["share-too-large", 30]);
    // On one pool its epics follow it, so there it can have less.
    assert.equal(shareOn(done(withShare(week, budget("storefront"), CODEX, 5)), "storefront/checkout", CODEX), 3);
    assert.deepEqual(boundsOf(week, budget("storefront"), CODEX), { least: 0, most: 75 });
  });

  test("a share that one pool cannot give is less there, and says so", () => {
    const tight = done(withShare(week, budget("storefront"), GEMINI, 65)); // 10 are left on Gemini
    const outcome = withShare(tight, budget("billing"), null, 30);
    assert.deepEqual(notesOf(outcome), [[GEMINI, "less", 25]]);
    assert.equal(shareOn(done(outcome), "billing", CLAUDE), 30);
    assert.equal(sliceOn(done(outcome), UNASSIGNED, GEMINI), 0);
    // The common division alone can refuse it.
    assert.deepEqual(refusal(withShare(tight, budget("billing"), null, 36)), ["share-too-large", 35]);
  });

  test("an exception stays when the common share changes, and an epic follows its product's", () => {
    assert.deepEqual(notesOf(withShare(week, budget("storefront"), null, 60)), [[GEMINI, "keeps", 25]]);
    assert.deepEqual(notesOf(withShare(week, budget("storefront/checkout"), null, 22)), [[GEMINI, "follows", 10]]);
  });

  test("the same number as everywhere is no exception, unless it would come out otherwise", () => {
    assert.equal(sharesOf(done(withShare(week, budget("billing"), CODEX, 15)), budget("billing"))!.only.size, 0);
    // Checkout has 18 there because Storefront differs, so 40 has to be its own. That is more than there is.
    assert.deepEqual(refusal(withShare(week, budget("storefront/checkout"), GEMINI, 40)), ["share-too-large", 25]);
    const small = divided({ shop: [50, { [CODEX]: 40 }], "shop/one": [30] });
    assert.equal(shareOn(small, "shop/one", CODEX), 24);
    assert.equal(shareOn(done(withShare(small, budget("shop/one"), CODEX, 30)), "shop/one", CODEX), 30);
  });

  test("taking an exception back gives the common share, or as much of it as is there", () => {
    assert.equal(shareOn(done(withShare(week, budget("storefront"), GEMINI, null)), "storefront", GEMINI), 55);
    const tight = done(withShare(week, budget("billing"), GEMINI, 60));
    const outcome = withShare(tight, budget("storefront"), GEMINI, null);
    assert.deepEqual(notesOf(outcome), [[GEMINI, "less", 30]]);
    assert.equal(sliceOn(done(outcome), UNASSIGNED, GEMINI), 0);
  });

  test("a product keeps what its epics have on a pool, as far as that is there", () => {
    const grown = done(withShare(done(withShare(week, budget("storefront/checkout"), CLAUDE, 50)), budget("storefront/checkout"), null, 10));
    const outcome = withShare(grown, budget("storefront"), null, 20);
    assert.deepEqual(notesOf(outcome), [[GEMINI, "keeps", 25], [CLAUDE, "more", 50]]);
    assert.equal(shareOn(done(outcome), "storefront", CODEX), 20);

    // Without its exception the product would need 70 for its epics, and 60 are there.
    const full = divided({ shop: [50, { [CODEX]: 60 }], "shop/one": [30], "shop/two": [20, { [CODEX]: 40 }], other: [10, { [CODEX]: 30 }] });
    const back = withShare(full, budget("shop"), CODEX, null);
    assert.deepEqual(notesOf(back), [[CODEX, "more", 60]]);
    assert.deepEqual([sliceOn(done(back), UNASSIGNED, CODEX), shareOn(done(back), "shop/one", CODEX)], [0, 20]);
  });

  test("a product's first share takes over what its epics have, and is at least that", () => {
    const epics = divided({ "shop/one": [30], "shop/two": [5, { [CODEX]: 40 }] });
    assert.equal(productOf(epics, "shop/one"), null);
    assert.deepEqual(refusal(withBudget(epics, "shop", "Shop", 34)), ["share-too-small", 35]);
    const outcome = withBudget(epics, "shop", "Shop", 50);
    assert.deepEqual(notesOf(outcome), [[CODEX, "more", 70]]);
    const division = done(outcome);
    assert.deepEqual([epicsOf(division, "shop"), sliceOn(division, "shop", null), sliceOn(division, UNASSIGNED, null)], [["shop/one", "shop/two"], 15, 40]);
  });

  test("when a product's budget goes, its epics keep what they have on each pool", () => {
    const division = withoutBudget(week, "storefront");
    assert.deepEqual([shareOn(division, "storefront/checkout", CLAUDE), shareOn(division, "storefront/checkout", GEMINI)], [40, 18]);
    assert.deepEqual([sliceOn(division, UNASSIGNED, null), sliceOn(division, UNASSIGNED, GEMINI)], [35, 57]);
    assert.equal(sliceOn(withoutBudget(week, "storefront/checkout"), "storefront", null), 55);
  });

  for (const seed of [1, 2, 3, 4]) {
    test(`any changes in any order leave every part at zero or more and every pool at 100, in random order ${seed}`, () => {
      let state = seed * 7919;
      const random = (below: number): number => (state = (state * 48271) % 2147483647) % below;
      const oneOf = <Item>(items: readonly Item[]): Item => items[random(items.length)]!;
      const owners = ["shop", "shop/one", "shop/two", "shop/three", "docs", "docs/site", "tools"];
      let division = UNDIVIDED;
      const seen = new Map<string, number>();
      const count = (what: string): void => void seen.set(what, (seen.get(what) ?? 0) + 1);
      for (let step = 0; step < 3000; step++) {
        const id = oneOf(owners);
        const has = division.budgets.has(id);
        const pool = oneOf([null, null, ...POOLS]);
        const what = `step ${step}: ${id} on ${pool}`;
        const target = random(8) === 0 ? RESERVE : budget(id);
        if (target !== RESERVE && !has) {
          const { least, most } = boundsOf(division, target, null);
          const share = least + random(Math.round((most - least) * 10) + 1) / 10;
          division = done(withBudget(division, id, id, share));
          count("added");
        } else if (target !== RESERVE && random(12) === 0) {
          const before = new Map(epicsOf(division, id).map((epic) => [epic, [null, ...POOLS].map((one) => shareOn(division, epic, one))]));
          division = withoutBudget(division, id);
          for (const [epic, shares] of before) assert.deepEqual([null, ...POOLS].map((one) => shareOn(division, epic, one)), shares, what);
          count("removed");
        } else if (pool !== null && random(4) === 0) {
          const outcome = withShare(division, target, pool, null);
          division = done(outcome);
          count("notes" in outcome && outcome.notes.length > 0 ? `taken back, ${outcome.notes[0]!.kind}` : "taken back");
        } else {
          const { least, most } = boundsOf(division, target, pool);
          assert.ok(least <= most, what);
          assert.deepEqual(refusal(withShare(division, target, pool, most + 0.1)), ["share-too-large", most], what);
          if (least > 0) assert.deepEqual(refusal(withShare(division, target, pool, least - 0.1)), ["share-too-small", least], what);
          const share = random(5) === 0 ? most : random(5) === 0 ? least : least + random(Math.round((most - least) * 10) + 1) / 10;
          const outcome = withShare(division, target, pool, share);
          division = done(outcome);
          assert.equal(shareOf(division, target, pool), Math.round(share * 10) / 10, what);
          if ("notes" in outcome) for (const note of outcome.notes) {
            assert.equal(shareOf(division, note.target, note.pool), note.share, what);
            count(note.kind);
          }
        }
        assert.ok(isWhole(division), what);
        for (const one of [null, ...POOLS, LATER]) is100(division, one);
      }
      for (const kind of ["added", "removed", "taken back", "less", "more", "keeps", "follows"]) assert.ok(seen.has(kind), `${kind} never happened`);
    });
  }
});
