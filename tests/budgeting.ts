import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { attributions, type Attributions } from "../src/labels/attribution.ts";
import { change, type Edit, type NewBudget } from "../src/budgets/catalog.ts";
import type { Seconds, Usage } from "../src/pools/types.ts";
import { Store, type LabelPart, type Thread } from "../src/store/store.ts";
import { MONDAY, used } from "./told.ts";

const made = new Set<Budgeting>();
process.on("exit", () => made.forEach((one) => one.remove()));

/** A store of 0.3 with two workspaces and the means to fill it, and to ask its file. Each thread has a conversation of its own name. */
export class Budgeting {
  readonly #folder = mkdtempSync(join(tmpdir(), "broam-budgeting-"));
  readonly store = new Store(this.#folder, "write", () => MONDAY);
  readonly #file = new DatabaseSync(join(this.#folder, "broam.db"));
  now: Seconds = MONDAY;

  constructor() {
    // A new file takes the time of the machine.
    this.run(`UPDATE budget SET created_at = ${MONDAY}`);
    this.run(`UPDATE share_history SET effective_at = ${MONDAY}`);
    made.add(this);
    for (const workspace of ["box", "lab"]) this.store.join({ workspace, name: workspace, address: "http://127.0.0.1:1", clients: [`agents/${workspace}`], token: workspace, session: "{}" }, MONDAY);
  }

  change<Result>(work: (edit: Edit) => Result): Result {
    return change(this.store, this.now, work);
  }
  ongoing = (name: string, share: number, rest: Partial<NewBudget> = {}): string => this.change((edit) => edit.create({ kind: "ongoing", name, share, ...rest }));
  epic = (name: string, share: number, rest: Partial<NewBudget> = {}): string => this.change((edit) => edit.create({ kind: "epic", name, share, ...rest }));

  thread(id: string, { workspace = "box", project = "shop", parent = null, group = null, latestRunAt = null }: Partial<Omit<Thread, "group">> & { readonly group?: string | null } = {}): void {
    this.store.saveThreads([{ workspace, id, project, title: id, parent, group: group === null ? null : { id: group, name: group }, latestRun: null, latestRunAt }]);
    this.store.saveSession(workspace, id, id, this.now);
  }
  say = (thread: string, part: LabelPart, value: string | null, workspace = "box"): void => this.store.addLabelEvent({ kind: "said", workspace, thread, part, value, by: { workspace } }, this.now);

  /** Keeps what threads used in an interval, in US dollars. */
  use(at: Seconds, by: Readonly<Record<string, number>>, rest: Partial<Usage> = {}): void {
    this.store.recordInterval({ start: at, usage: Object.entries(by).map(([session, usd]) => used(session, usd, rest)) });
  }

  get counts(): Attributions {
    return attributions(this.store);
  }
  /** The name of the budget that a thread counts in, and by which step. */
  of(thread: string | null, { at, workspace = "box" }: { readonly at?: Seconds; readonly workspace?: string } = {}): string {
    const { budget, slice, by } = this.counts.of(workspace, thread, at);
    return `${budget.name}${slice === null ? "" : ` > ${slice.name}`}, ${by}`;
  }
  sql = (text: string, ...values: SQLInputValue[]): Record<string, unknown>[] => this.#file.prepare(text).all(...values).map((row) => ({ ...row }));
  run = (text: string, ...values: SQLInputValue[]): void => void this.#file.prepare(text).run(...values);

  remove(): void {
    made.delete(this);
    for (const one of [this.#file, this.store]) one.close();
    rmSync(this.#folder, { recursive: true, force: true });
  }
}
