import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { problemsOf, resolve } from "../src/budgets/catalog.ts";
import { Reporting, weekOf } from "../src/budgets/reporting.ts";
import { attributions } from "../src/labels/attribution.ts";
import { WEEK } from "../src/pools/types.ts";
import { Store } from "../src/store/store.ts";
import { workTypeNames } from "../src/work-types/work-types.ts";
import { assertFitsSchema } from "./definition.ts";
import { close } from "./running.ts";

/** A minute after the files of 0.2.0 were left. */
const UPDATED = 1_807_585_260;

test("after an update from 0.2.0, its budgets, threads and weeks are all there under the rules of 0.3", () => {
  const folder = mkdtempSync(join(tmpdir(), "broam-after-update-"));
  try {
    const old = new DatabaseSync(join(folder, "broam.db"));
    old.exec(readFileSync(new URL("releases/0.2.0/broam.sql", import.meta.url), "utf8"));
    old.close();
    const store = new Store(folder, "write", () => UPDATED);
    const { books } = store;
    const file = new DatabaseSync(join(folder, "broam.db"), { readOnly: true });
    const ask = (sql: string): Record<string, unknown>[] => file.prepare(sql).all();
    const budgets = books.budgets();
    assert.deepEqual(problemsOf(budgets, workTypeNames(books)), [], "what 0.2 had is sound");

    // What a label said leads to the same budget, unless an epic's thread group or a thread above comes before it.
    const counts = attributions(store);
    const labelled = ask("SELECT workspace, thread, budget_id AS budget, 1 AS pinned FROM thread_attribution UNION ALL SELECT workspace, thread, declared_budget, 0 FROM thread_meta WHERE declared_budget IS NOT NULL");
    assert.ok(labelled.length > 0);
    let ended = 0;
    for (const { workspace, thread, budget, pinned } of labelled) {
      const found = counts.of(workspace as string, thread as string);
      const { status } = resolve(books, budget as string)!.budget;
      // An epic that had ended by then decides nothing any more.
      if (status === "closed") ended++;
      else if (pinned === 1 || found.by === "declared") assert.equal(found.budget.id, resolve(books, budget as string)!.budget.id, thread as string);
      else assert.ok(["operator", "epic-thread-group", "ancestor"].includes(found.by), `${thread as string} counts by ${found.by}`);
    }
    assert.ok(ended < labelled.length);

    const reporting = new Reporting(store, { capacity: () => 1000, lent: () => new Map() });
    const from = weekOf(store.oldestInterval()!);
    const report = reporting.report({ from: from - 8 * WEEK, to: weekOf(UPDATED) + WEEK, now: UPDATED });
    assertFitsSchema("Report", { ...report, next: null });
    assert.ok(report["old-weeks"].length > 0);
    assert.ok(report["old-weeks"].every(({ "ended-at": ended }) => Date.parse(ended) / 1000 <= UPDATED));
    const all = ask("SELECT sum(price + unpriced_tokens * (SELECT sum(price) / sum(tokens - unpriced_tokens) FROM usage AS own WHERE own.provider = usage.provider)) AS usd FROM usage")[0]!["usd"] as number;
    close(report.weeks.flatMap((week) => week.budgets).reduce((sum, one) => sum + one["used-usd"], 0), all, 0.1);

    const lifetimes = store.lifetimeSpend();
    const epics = reporting.epics(UPDATED);
    assert.deepEqual([...epics.keys()].sort(), budgets.filter(({ kind }) => kind === "epic").map(({ id }) => id).sort());
    for (const [id, { spent }] of epics) assert.ok(spent >= (lifetimes.get(id) ?? 0));
    file.close();
    store.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
