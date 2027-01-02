import { createHash } from "node:crypto";

import { DAY, HOUR, intervalAt, intervalFrom, MINUTE, WEEK, type Seconds } from "../pools/types.ts";
import { BUDGET_TABLES, UNASSIGNED_BUDGET } from "./budget-tables.ts";
import type { Database, Row } from "./database.ts";

// The step from the files of 0.2 to those of 0.3. docs/technical-designs/unified-budgets-and-attribution.yml says what becomes of
// everything. What 0.2 has stays as it is beside what is made of it. All of it is written out here, and nothing of the present
// rules is used, because a migration that was released has to do the same for ever.

/** What 0.2 calls Unassigned. */
const UNASSIGNED = "unassigned";
/** Until when a start that was admitted keeps what is set aside for it, while it has not begun. */
const BEGINS_WITHIN = 10 * MINUTE;
/** What 0.2 knows as steps of a task. They are on the list of types only where a person gave one a budget or a limit. */
const STEPS: ReadonlySet<string> = new Set(["building", "review", "orchestration"]);

const textOf = (row: Row | undefined, name: string): string | null => (row?.[name] as string | null | undefined) ?? null;
const numberOf = (row: Row | undefined, name: string): number | null => (row?.[name] as number | null | undefined) ?? null;
const tenths = (share: number): number => Math.round(share * 10);

const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** A ULID of a time that follows from what it is for, so that the same file always gets the same. */
function ulid(at: Seconds, of: string): string {
  const random = createHash("sha256").update(`broam 0.3.0\n${of}`).digest().subarray(0, 10);
  let value = (BigInt(at * 1000) << 80n) | BigInt(`0x${random.toString("hex")}`);
  let text = "";
  for (let count = 0; count < 26; count++) {
    text = DIGITS[Number(value & 31n)]! + text;
    value >>= 5n;
  }
  return text;
}

// Pools.

interface Window {
  readonly provider: string;
  readonly account: string;
  readonly window: string;
}
const poolId = ({ provider, window }: Pick<Window, "provider" | "window">): string => `${provider}/${window}`;
/** The word of a window's name that says for which models it is, or `null` for all of its provider's. */
const familyOf = (window: string): string | null => window.toLowerCase().split("-").find((word) => word !== "" && !/^(\d+[mhdw]|weekly|monthly|primary|secondary|tertiary)$/u.test(word)) ?? null;
/** Whether a limit is for a week, which a provider can give in minutes, rounded down. Of one that is gone only its settled periods say it. */
const isWeek = (length: number | null, settled: number | null = null): boolean => (length === null ? settled !== null && settled > DAY : Math.abs(length - WEEK) < HOUR);
const SETTLED = "(SELECT max(resets_at - start) FROM period WHERE period.provider = own.provider AND period.account = own.account AND period.window = own.window)";

/** Says which weeks of a provider are inside no other, so that work that is added up over them counts once. */
function independence(db: Database): (pool: Window) => boolean {
  const whole = new Set<string>();
  for (const { provider, account, window, length, settled } of db.all(`SELECT provider, account, window, max(length) AS length, ${SETTLED} AS settled FROM (SELECT provider, account, window, length FROM usage_limit UNION ALL SELECT DISTINCT provider, account, window, NULL FROM period) AS own GROUP BY provider, account, window`)) {
    if (isWeek(length as number | null, settled as number | null) && familyOf(window as string) === null) whole.add(`${provider}/${account}`);
  }
  return ({ provider, account, window }) => familyOf(window) === null || !whole.has(`${provider}/${account}`);
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((one, other) => one - other);
  return (sorted[Math.ceil(sorted.length / 2) - 1]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}

/**
 * How many US dollars of work one percent of each weekly pool takes now: the median of the last ten rises of five points, those
 * until the last settled week, which 0.2 kept, and those since. A rise that took over a quarter more begins anew, and one that
 * took over a quarter less is left out. A pool that has not risen by five points yet is not among them.
 */
function rates(db: Database): ReadonlyMap<string, number> {
  const found = new Map<string, number>();
  const limits = db.all("SELECT provider, account, window, length, beginning, learned FROM usage_limit");
  for (const limit of limits) {
    if (!isWeek(limit["length"] as number | null)) continue;
    const [provider, account, window] = [limit["provider"] as string, limit["account"] as string, limit["window"] as string];
    let stretches = [...((JSON.parse(textOf(limit, "learned") ?? "null") as { readonly stretches: readonly number[] } | null)?.stretches ?? [])];
    const beginning = JSON.parse(textOf(limit, "beginning") ?? "null") as { readonly at: Seconds } | null;
    const readings = db.all("SELECT at, used, resets_at FROM reading WHERE provider = ? AND account = ? AND window = ? AND at >= ? ORDER BY at", provider, account, window, beginning?.at ?? 0) as unknown as { at: Seconds; used: number; resets_at: Seconds | null }[];
    if (readings.length > 0) {
      const family = familyOf(window);
      const others = limits.filter((one) => one["provider"] === provider).map((one) => familyOf(one["window"] as string) ?? "");
      const draws = (model: string | null): boolean => {
        if (family === null) return true;
        const words = (model ?? "").toLowerCase().split(/[^a-z0-9]+/u);
        // Antigravity's group for every model that has none of its own.
        return family === "3p" ? model !== null && !words.some((word) => others.includes(word)) : words.includes(family);
      };
      const usage = db.all("SELECT start, model, price, tokens, unpriced_tokens FROM usage WHERE provider = ? AND account IN (?, '') AND start >= ? ORDER BY start", provider, account, beginning === null ? intervalFrom(readings[0]!.at) : intervalFrom(beginning.at)).filter(({ model }) => draws(model as string | null));
      let before = { used: beginning === null ? readings[0]!.used : 0, resetsAt: readings[0]!.resets_at };
      let done = { price: 0, tokens: 0, unpriced: 0 };
      let next = 0;
      for (const { at, used, resets_at: resetsAt } of readings) {
        for (; next < usage.length && (usage[next]!["start"] as number) < intervalFrom(at); next++) {
          const { price, tokens, unpriced_tokens: unpriced } = usage[next]!;
          done = { price: done.price + (price as number), tokens: done.tokens + (tokens as number), unpriced: done.unpriced + (unpriced as number) };
        }
        const hasReset = used < before.used - 1 || (resetsAt !== null && before.resetsAt !== null && resetsAt > before.resetsAt + HOUR);
        const rise = used - before.used;
        if (!hasReset && rise < 5) continue;
        if (!hasReset && done.price > 0 && done.unpriced <= done.tokens / 10) {
          const figure = done.price / rise;
          for (let count = Math.floor(rise / 5); count > 0; count--) {
            const present = stretches.length === 0 ? figure : median(stretches.slice(-10));
            if (figure > present * 1.25) stretches = [figure];
            else if (figure >= present * 0.75) stretches.push(figure);
          }
        }
        before = { used, resetsAt };
        done = { price: 0, tokens: 0, unpriced: 0 };
      }
    }
    if (stretches.length > 0) found.set(poolId({ provider, window }), median(stretches.slice(-10)));
  }
  return found;
}

// Budgets.

interface Rules {
  readonly "work-types": string[];
  readonly "thread-groups": string[];
  readonly repos: string[];
  readonly projects: { readonly workspace: string; readonly project: string }[];
  readonly workspaces: string[];
  readonly operator: null;
}

/** What people had set in 0.2. What was taken away is not in it. */
type Settings = ReadonlyMap<string, { readonly value: unknown; readonly change: string }>;
const settingsOf = (db: Database): Settings => new Map(db.all("SELECT name, value, change FROM setting WHERE value IS NOT NULL ORDER BY rowid").map(({ name, value, change }) => [name as string, { value: JSON.parse(value as string) as unknown, change: change as string }]));
const under = (settings: Settings, prefix: string): string[] => [...settings.keys()].filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));

/** What covers what: what each budget of 0.2 covers, in the form of 0.3. Its first thread group is its own one. */
function coversOf(settings: Settings, owner: string): { readonly group: string | null; readonly rules: Rules } {
  const rules: Rules = { "work-types": [], "thread-groups": [], repos: [], projects: [], workspaces: [], operator: null };
  for (const key of under(settings, "cover:").sort()) {
    if (settings.get(`cover:${key}`)!.value !== owner) continue;
    const [kind, first, second] = JSON.parse(key) as [string, string, string];
    if (kind === "work-type") rules["work-types"].push(first);
    else if (kind === "thread-group") rules["thread-groups"].push(first);
    else if (kind === "project") rules.projects.push({ workspace: first, project: second });
    else rules.workspaces.push(first);
  }
  return { group: rules["thread-groups"].shift() ?? null, rules };
}

/** An estimate of 0.2 says what each provider would take for all of the epic, so the bet is what the one with the most would. */
function betOf(db: Database, settings: Settings, epic: string): readonly [usd: number | null, total: number | null, done: number | null] {
  // The end of an epic took its estimate away, and only the record has it then.
  const estimate = (settings.get(`estimate:${epic}`)?.value ?? JSON.parse(textOf(db.get("SELECT value FROM recorded WHERE name = ? AND value IS NOT NULL ORDER BY number DESC LIMIT 1", `estimate:${epic}`), "value") ?? "null")) as
    | { readonly tasks: number | null; readonly finishedTasks: number; readonly work: readonly { readonly provider: string; readonly usd: number }[] }
    | null;
  if (estimate === null) return [null, null, null];
  const byProvider = [...Map.groupBy(estimate.work, ({ provider }) => provider).values()].map((lines) => lines.reduce((sum, { usd }) => sum + usd, 0));
  return [byProvider.length === 0 ? null : Math.max(...byProvider), estimate.tasks, estimate.finishedTasks];
}

/** When a budget of 0.2 or an epic began, as far as something still says it. */
function beganAt(db: Database, settings: Settings, owner: string, latest: Seconds): Seconds {
  const added = numberOf(db.get("SELECT max(at) AS at FROM change WHERE action = 'budget.add' AND undone_by IS NULL AND json_extract(answer, '$.budget') = ?", owner), "at");
  const set = numberOf(db.get("SELECT min(at) AS at FROM change WHERE id IN (?, ?)", settings.get(`budget:${owner}`)?.change ?? null, settings.get(`share:budget:${owner}`)?.change ?? null), "at");
  const named = numberOf(db.get("SELECT min(at) AS at FROM label_event WHERE value = ? AND (kind = 'covered' OR (kind = 'said' AND part = 'owner'))", owner), "at");
  return Math.min(latest, added ?? Math.min(set ?? Infinity, named ?? Infinity));
}

/** Where the work of an owner without a budget counts: in its product's, when that has one. */
const productOf = (owner: string): string | null => /^([^/]+)\/[^/]+$/u.exec(owner)?.[1] ?? null;
/** Has the paths of epics without a budget lead to their products' budgets. One whose product has none leads nowhere. */
function aliasEpics(db: Database, owners: Iterable<string>): void {
  for (const owner of owners) {
    const product = productOf(owner);
    if (product !== null) db.run("INSERT OR IGNORE INTO budget_alias SELECT ?, budget_id, 0 FROM budget_alias JOIN budget ON budget.id = budget_id WHERE legacy_owner = ? AND is_direct = 1 AND budget.kind = 'ongoing'", owner, product);
  }
}
const aliasesOf = (db: Database): ReadonlyMap<string, string> => new Map(db.all("SELECT legacy_owner, budget_id FROM budget_alias").map(({ legacy_owner: owner, budget_id: id }) => [owner as string, id as string]));

interface FieldChange {
  readonly target: { readonly kind: "budget" | "reserve"; readonly id: string | null; readonly name: string };
  readonly field: string;
  readonly before: number;
  readonly after: number;
}

/** Makes every budget and every epic that is finished now, with the paths that lead to them. Gives what of their shares is not as it was. */
function makeBudgets(db: Database, settings: Settings, now: Seconds): FieldChange[] {
  const changes: FieldChange[] = [];
  const shareOf = (target: string, unset = 0): number => (settings.get(`share:${target}`)?.value as number | undefined) ?? unset;
  const is = (name: string): number => (settings.get(name)?.value === true ? 1 : 0);
  const dropped = (target: FieldChange["target"], of: string, share: number): void => {
    for (const pool of under(settings, `share:${of}@`)) changes.push({ target, field: `share@${pool}`, before: settings.get(`share:${of}@${pool}`)!.value as number, after: share });
  };
  const make = (owner: string, kind: "ongoing" | "epic" | "system", name: string, share: number, closedAt: Seconds | null): string => {
    const { group, rules } = coversOf(settings, owner);
    const at = owner === UNASSIGNED ? now : beganAt(db, settings, owner, closedAt ?? now);
    const id = owner === UNASSIGNED ? UNASSIGNED_BUDGET : `bdg_${ulid(at, `budget ${owner}`)}`;
    db.run(
      `INSERT INTO budget (id, kind, status, name, description, share, lends, never_borrows, rules_json, thread_group, estimate_usd, tasks_total, tasks_done, created_at, closed_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, kind, closedAt === null ? "active" : "closed", name, share, 1 - is(`keeps:${owner}`), is(`never-borrows:${owner}`), JSON.stringify(rules), group, ...(kind === "epic" ? betOf(db, settings, owner) : [null, null, null]), at, closedAt,
    );
    db.run("INSERT INTO budget_alias VALUES (?, ?, 1)", owner, id);
    db.run("INSERT INTO share_history VALUES (?, ?, ?)", id, now, share);
    return id;
  };

  const reserve = shareOf("reserve", 10);
  const owners = under(settings, "budget:");
  let left = 1000 - tenths(reserve);
  for (const owner of owners) {
    const isEpic = owner.includes("/");
    const whole = shareOf(`budget:${owner}`);
    // A product's share had those of its epics in it.
    const inside = isEpic ? 0 : owners.filter((one) => productOf(one) === owner).reduce((sum, epic) => sum + tenths(shareOf(`budget:${epic}`)), 0);
    const share = Math.max(0, tenths(whole) - inside) / 10;
    const name = settings.get(`budget:${owner}`)!.value as string;
    const target = { kind: "budget", id: make(owner, isEpic ? "epic" : "ongoing", name, share, null), name } as const;
    left -= tenths(share);
    if (share !== whole) changes.push({ target, field: "share", before: whole, after: share });
    dropped(target, `budget:${owner}`, share);
  }
  make(UNASSIGNED, "system", "Unassigned", Math.max(0, left) / 10, null);
  dropped({ kind: "reserve", id: null, name: "Reserve" }, "reserve", reserve);

  const finished = db.all("SELECT finish.epic, finish.name, change.at FROM finish JOIN change ON change.id = finish.change JOIN setting ON setting.name = 'end:' || finish.epic AND setting.value = '\"finished\"' AND setting.change = finish.change ORDER BY finish.rowid");
  for (const { epic, name, at } of finished) if (!owners.includes(epic as string)) make(epic as string, "epic", name as string, 0, at as Seconds);

  aliasEpics(db, db.all(
    `SELECT value AS owner FROM label_event WHERE value IS NOT NULL AND ((kind = 'said' AND part = 'owner') OR kind = 'covered')
     UNION SELECT owner FROM period_charge WHERE owner IS NOT NULL UNION SELECT owner FROM removed_charge WHERE owner IS NOT NULL UNION SELECT owner FROM workflow
     UNION SELECT json_extract(value, '$.work.owner') FROM setting WHERE substr(name, 1, 6) = 'ready:' AND json_extract(value, '$.work.owner') IS NOT NULL`,
  ).map(({ owner }) => owner as string));
  return changes;
}

/** Keeps where each thread is, and turns the label that counts for it into an operator's choice or into what it declares. */
function takeThreads(db: Database, aliases: ReadonlyMap<string, string>, now: Seconds): void {
  db.run("INSERT INTO thread_meta (workspace, thread, project, thread_group, updated_at) SELECT workspace, id, project, thread_group, ? FROM thread", now);
  const said = db.all(
    `SELECT workspace, thread, value, by, at FROM label_event AS own WHERE kind = 'said' AND part = 'owner' AND undone_at IS NULL AND value IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM label_event AS later WHERE later.kind = 'said' AND later.part = 'owner' AND later.undone_at IS NULL AND later.workspace = own.workspace AND later.thread = own.thread AND later.number > own.number)`,
  );
  for (const { workspace, thread, value, by, at } of said) {
    const budget = aliases.get(value as string);
    if (budget === undefined) continue;
    const isPerson = "issuer" in (JSON.parse((by as string | null) ?? "{}") as object);
    if (isPerson) db.run("INSERT INTO thread_attribution VALUES (?, ?, ?, ?, NULL)", workspace!, thread!, budget, at!);
    else db.run("INSERT INTO thread_meta (workspace, thread, declared_budget, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET declared_budget = excluded.declared_budget", workspace!, thread!, budget, now);
  }
}

function makeWorkTypes(db: Database, settings: Settings, now: Seconds): void {
  const owners = new Set(under(settings, "budget:"));
  const limited = new Set([
    ...under(settings, "cover:").flatMap((key) => {
      const [kind, type] = JSON.parse(key) as [string, string];
      return kind === "work-type" && owners.has(settings.get(`cover:${key}`)!.value as string) ? [type] : [];
    }),
    ...under(settings, "share:cap:").map((name) => name.split("@")[0]!),
  ]);
  const used = db.all(
    `SELECT DISTINCT value FROM label_event AS own JOIN thread ON thread.workspace = own.workspace AND thread.id = own.thread
     WHERE kind = 'said' AND part = 'work-type' AND undone_at IS NULL AND value IS NOT NULL AND latest_run_at >= ?
     AND NOT EXISTS (SELECT 1 FROM label_event AS later WHERE later.kind = 'said' AND later.part = 'work-type' AND later.undone_at IS NULL AND later.workspace = own.workspace AND later.thread = own.thread AND later.number > own.number)`,
    now - 30 * DAY,
  ).map(({ value }) => value as string);
  for (const name of [...new Set([...limited, ...used.filter((type) => !STEPS.has(type))])].sort()) {
    db.run("INSERT INTO work_type (id, name, description, review_needed, created_at) VALUES (?, ?, '', ?, ?)", `wt_${ulid(now, `work type ${name}`)}`, name, STEPS.has(name) ? 1 : 0, now);
  }
}

// What was used.

/**
 * Writes down what each budget used in intervals that are gone, from the weeks that are settled. What the kept intervals still
 * have of such a week is taken off, each from the charge of its own conversation and model, because it is added to this later.
 */
function takeLifetimes(db: Database, aliases: ReadonlyMap<string, string>, isIndependent: (pool: Window) => boolean): void {
  const spent = new Map<string, number>();
  const lengths = new Map(db.all("SELECT provider, account, window, length FROM usage_limit").map(({ provider, account, window, length }) => [`${provider}/${account}/${window}`, length as number | null]));
  const prices = pricesOf(db);
  for (const { provider, account, window, start, end, resets_at: resetsAt, measured_from: from, work_per_percent: rate } of db.all("SELECT * FROM period")) {
    const pool = { provider: provider as string, account: account as string, window: window as string };
    if (!isWeek(lengths.get(`${provider}/${account}/${window}`) ?? null, (resetsAt as number) - (start as number)) || !isIndependent(pool)) continue;
    const charges = db.all("SELECT client, session, model, owner, latest, work FROM period_charge WHERE provider = ? AND account = ? AND window = ? AND end = ? ORDER BY latest, rowid", provider!, account!, window!, end!) as unknown as { client: string | null; session: string | null; model: string | null; owner: string | null; latest: Seconds; work: number }[];
    // Where nothing in a week had a price, 0.2 counted its tokens in place of dollars, and a conversation takes thousands.
    if (rate === null && charges.every(({ work }) => Number.isInteger(work)) && charges.some(({ work }) => work >= 1000)) continue;
    const kept = new Map<(typeof charges)[number], number>();
    const keyOf = ({ client, session, model }: { readonly client?: unknown; readonly session?: unknown; readonly model?: unknown }): string => JSON.stringify([client, session, model]);
    const own = Map.groupBy(charges, keyOf);
    for (const use of db.all("SELECT start, client, session, model, price, unpriced_tokens FROM usage WHERE provider = ? AND account IN (?, '') AND start >= ? AND start < ?", provider!, account!, from!, end!)) {
      // One conversation can have worked for several owners, one after the other.
      const of = own.get(keyOf(use));
      const charge = of?.find(({ latest }) => latest >= (use["start"] as number)) ?? of?.at(-1);
      if (charge !== undefined) kept.set(charge, (kept.get(charge) ?? 0) + (use["price"] as number) + (use["unpriced_tokens"] as number) * (prices.get(provider as string) ?? 0));
    }
    for (const charge of charges) {
      const budget = aliases.get(charge.owner ?? UNASSIGNED);
      if (budget !== undefined) spent.set(budget, (spent.get(budget) ?? 0) + Math.max(0, charge.work - (kept.get(charge) ?? 0)));
    }
  }
  for (const [budget, usd] of spent) db.run("INSERT INTO budget_lifetime_spend VALUES (?, ?)", budget, usd);
}
/** What a token of each provider costs on average, for those without a price. */
const pricesOf = (db: Database): ReadonlyMap<string, number> => new Map(db.all("SELECT provider, sum(price) / sum(tokens - unpriced_tokens) AS price FROM usage GROUP BY provider HAVING sum(tokens - unpriced_tokens) > 0").map(({ provider, price }) => [provider as string, price as number]));

/** Puts US dollars beside what allowances paid in percent, and beside what is left of the overrides that still hold. */
function takePayments(db: Database, aliases: ReadonlyMap<string, string>, isIndependent: (pool: Window) => boolean, now: Seconds): void {
  const rate = rates(db);
  for (const { provider, account, window } of db.all("SELECT DISTINCT provider, account, window FROM paid")) {
    const pool = { provider: provider as string, account: account as string, window: window as string };
    // What is paid on a limit inside another is paid on that one too.
    if (isIndependent(pool)) db.run("UPDATE paid SET usd = percent * ? WHERE provider = ? AND account = ? AND window = ?", rate.get(poolId(pool)) ?? null, provider!, account!, window!);
  }
  for (const { budget } of db.all("SELECT DISTINCT budget FROM paid")) db.run("UPDATE paid SET budget_id = ? WHERE budget = ?", aliases.get(budget as string) ?? UNASSIGNED_BUDGET, budget!);

  const active = db.all(
    `SELECT id, amount FROM override WHERE withdrawn_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM workspace_removal WHERE workspace_removal.workspace = override.workspace AND workspace_removal.number > override.number AND undone_at IS NULL)`,
  );
  for (const { id, amount } of active) {
    const pools = db.all(
      `SELECT provider, window, until, coalesce((SELECT sum(percent) FROM paid WHERE paid.provider = own.provider AND paid.account = own.account AND paid.window = own.window AND kind = 'override' AND allowance = override_id), 0) AS used
       FROM override_pool AS own WHERE override_id = ? AND settled_used IS NULL AND until > ?`,
      id!, now,
    ) as unknown as { provider: string; window: string; until: Seconds; used: number }[];
    const [limit, isOpen] = [JSON.parse(amount as string) as number | "no-limit", pools.length > 0];
    const left = limit === "no-limit" ? [] : pools.filter(({ used }) => used < limit);
    if (!isOpen || (limit !== "no-limit" && left.length === 0)) continue;
    const dollars = left.flatMap((pool) => (rate.has(poolId(pool)) ? [((limit as number) - pool.used) * rate.get(poolId(pool))!] : []));
    const paid = numberOf(db.get("SELECT sum(usd) AS usd FROM paid WHERE kind = 'override' AND allowance = ?", id!), "usd") ?? 0;
    db.run("UPDATE override SET usd = ?, expires_at = ? WHERE id = ?", dollars.length === 0 ? null : paid + Math.max(...dollars), Math.min(now + (limit === "no-limit" ? DAY : WEEK), ...(limit === "no-limit" ? pools : left).map(({ until }) => until)), id!);
  }
}

/** Takes `broam.db` from 0.2 to 0.3. It is called in a transaction. */
export function takeStore(db: Database, now: Seconds): void {
  db.exec(`${BUDGET_TABLES}
    ALTER TABLE paid ADD COLUMN budget_id TEXT;
    ALTER TABLE paid ADD COLUMN usd REAL;
    ALTER TABLE override ADD COLUMN usd REAL;
    ALTER TABLE override ADD COLUMN expires_at INTEGER;
    ALTER TABLE override ADD COLUMN confirms_reservations INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE project ADD COLUMN repo TEXT;
    -- Whose turn it was to borrow on single limits, and which gates were narrowed on them, says nothing about all of them together.
    DELETE FROM borrower;
    DROP TABLE narrowed;`);
  const settings = settingsOf(db);
  const isIndependent = independence(db);
  const changes = makeBudgets(db, settings, now);
  const aliases = aliasesOf(db);
  takeThreads(db, aliases, now);
  makeWorkTypes(db, settings, now);
  takeLifetimes(db, aliases, isIndependent);
  takePayments(db, aliases, isIndependent, now);
  const count = (where: string): number => numberOf(db.get(`SELECT count(*) AS count FROM budget WHERE ${where}`), "count")!;
  const summary = `Updated from Broam 0.2: ${count("kind = 'ongoing'")} ongoing budgets, ${count("kind = 'epic' AND status = 'active'")} active and ${count("status = 'closed'")} closed epics. Every share now counts for all providers together`;
  db.run("INSERT INTO audit_event VALUES (?, ?, ?, 'broam', NULL, ?, ?)", `ae_${ulid(now, "update")}`, now, JSON.stringify({ kind: "broam" }), summary, JSON.stringify(changes));
}

/** Takes `turns.db` from 0.2 to 0.3, by what `broam.db` has become. It is called in a transaction of the first. */
export function takeTurns(db: Database, store: Database, now: Seconds): void {
  db.exec(`
    ALTER TABLE start ADD COLUMN expected_usd REAL;
    ALTER TABLE start ADD COLUMN wake_attempt INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE start ADD COLUMN delivered_unused_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE start ADD COLUMN woken_at INTEGER;
    ALTER TABLE start ADD COLUMN told_at INTEGER;
    ALTER TABLE start ADD COLUMN next_try_at INTEGER;
    ALTER TABLE start ADD COLUMN is_reserved INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE start ADD COLUMN release TEXT;
    ALTER TABLE claim ADD COLUMN slice TEXT;
    ALTER TABLE claim ADD COLUMN usd REAL;
    ALTER TABLE claim ADD COLUMN release TEXT;
    ALTER TABLE pending_send DROP COLUMN pools;
    DROP INDEX start_reserved;
    CREATE INDEX start_queued ON start (created_at) WHERE status = 'queued';`);

  // Only a start can name an epic that nothing in the other file does.
  store.transaction(() => aliasEpics(store, db.all("SELECT DISTINCT owner FROM start UNION SELECT json_extract(work, '$.owner') FROM release WHERE json_extract(work, '$.owner') IS NOT NULL").map(({ owner }) => owner as string)));
  const aliases = aliasesOf(store);
  // Work whose owner leads nowhere has none, so that its type and its place decide.
  for (const { owner } of db.all("SELECT DISTINCT owner FROM start")) db.run("UPDATE start SET owner = ? WHERE owner = ?", aliases.get(owner as string) ?? "", owner!);
  for (const { number, owner } of db.all("SELECT number, json_extract(work, '$.owner') AS owner FROM release WHERE json_extract(work, '$.owner') IS NOT NULL")) db.run("UPDATE release SET work = json_set(work, '$.owner', ?) WHERE number = ?", aliases.get(owner as string) ?? "", number!);
  // A budget can be gone since a run that goes on was set aside for in it.
  for (const table of ["claim", "pending_send"]) for (const { budget } of db.all(`SELECT DISTINCT budget FROM ${table}`)) db.run(`UPDATE ${table} SET budget = ? WHERE budget = ?`, aliases.get(budget as string) ?? UNASSIGNED_BUDGET, budget!);

  db.run("UPDATE start SET status = 'queued' WHERE status = 'waiting' AND for_thread IS NOT NULL");
  db.run("UPDATE start SET reserved = '{}' WHERE reserved <> '{}' AND (status <> 'admitted' OR (run_id IS NULL AND admitted_at <= ?) OR run_ended_at < ?)", now - BEGINS_WITHIN, intervalAt(numberOf(store.get("SELECT value FROM state WHERE name = 'intervals-to'"), "value") ?? 0));
  const rate = rates(store);
  // One model's work counts on several limits, each of which says the same in a percentage of its own.
  const dollarsOf = (parts: string): number | null => {
    const dollars = Object.entries(JSON.parse(parts) as Record<string, number>).flatMap(([pool, percent]) => (rate.has(pool) ? [percent * rate.get(pool)!] : []));
    return dollars.length === 0 ? null : Math.max(...dollars);
  };
  for (const { id, reserved } of db.all("SELECT id, reserved FROM start WHERE reserved <> '{}'")) db.run("UPDATE start SET is_reserved = 1, expected_usd = ? WHERE id = ?", dollarsOf(reserved as string), id!);
  for (const { number, parts } of db.all("SELECT rowid AS number, parts FROM claim")) db.run("UPDATE claim SET usd = ? WHERE rowid = ?", dollarsOf(parts as string), number!);
  // What was released was a part of one limit each. What ready work gets from now on is in US dollars, and it gets that at the next look.
  db.run("UPDATE release SET ended_at = ? WHERE ended_at IS NULL", now);
  db.exec(`
    ALTER TABLE start DROP COLUMN reserved;
    ALTER TABLE start DROP COLUMN releases;
    ALTER TABLE claim DROP COLUMN parts;
    ALTER TABLE claim DROP COLUMN releases;
    CREATE INDEX start_reserved ON start (admitted_at) WHERE status = 'admitted' AND is_reserved = 1;`);

  // One gate for each budget, without a pool. Its numbers go on, and what it is now is found again. The gate of a budget that is gone for good has nothing to go on as.
  const gates = Map.groupBy(db.all("SELECT budget, state, number, at, published_number FROM gate_state ORDER BY state = 'removed', number DESC"), ({ budget }) => aliases.get(budget as string));
  db.run("DELETE FROM gate_state");
  for (const [budget, rows] of gates) {
    if (budget === undefined) continue;
    const most = (name: string): number => Math.max(...rows.map((row) => row[name] as number));
    db.run("INSERT INTO gate_state (budget, pool, state, number, at, gate, published_number) VALUES (?, '', ?, ?, ?, NULL, ?)", budget, rows[0]!["state"]!, most("number"), most("at"), most("published_number"));
  }
}
