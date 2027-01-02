import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

import type { Borrower } from "../decisions/borrowers.ts";
import type { Amount, BudgetId, KnownProvider, OverrideId, Owner, PoolId, ReadyItemId, Share } from "../interface/v0-2/http-api.generated.ts";
import { isLimit } from "../pools/limits.ts";
import { summed, type Charge, type EndedPeriod, type Learned, type MeasuredPeriod } from "../pools/measure.ts";
import type { Beginning } from "../pools/periods.ts";
import { DAY, endOf, HOUR, INTERVAL, MINUTE, WEEK, type Interval, type Limit, type Reading, type Seconds, type Usage, type UsageIn } from "../pools/types.ts";
import { DRIVERS } from "../sources/sessions.ts";
import { parseStoredNeedAnswer, type ParsedNeed, type RequestSample } from "../turns/need.ts";
import { Books } from "./books.ts";
import { BUDGET_TABLES, FIRST_BUDGET, UNASSIGNED_BUDGET } from "./budget-tables.ts";
import { Database, type Access, type Row, type Tables } from "./database.ts";
import { takeStore } from "./from-0-2.ts";
import type { Estimate } from "../budgets/estimates.ts";
import type { Announcement } from "../pools/expected-resets.ts";
import type { Stood, StoodAll } from "../budgets/settling.ts";
import type { RecordedPromotion } from "../pools/promotions.ts";

const SCHEMA = `
-- An interval of measured usage that is over. One that is here is never taken again.
CREATE TABLE IF NOT EXISTS interval (start INTEGER PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS usage (
  -- The account and the workspace are those of then. A workspace that nobody had joined with the key yet is filled in when one does, and so is an account that nothing said.
  start INTEGER NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL, workspace TEXT, client TEXT, session TEXT, model TEXT,
  requests INTEGER NOT NULL, tokens INTEGER NOT NULL, price REAL NOT NULL, unpriced_tokens REAL NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS usage_of_account ON usage (provider, account, start);
-- Each model's requests in each hour, so that nobody has to count them.
CREATE TABLE IF NOT EXISTS measured_model (hour INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, unpriced_tokens REAL NOT NULL, PRIMARY KEY (hour, provider, model)) STRICT, WITHOUT ROWID;
-- Every conversation that was measured, so that nobody has to look through the usage for one.
CREATE TABLE IF NOT EXISTS measured_session (workspace TEXT NOT NULL, client TEXT NOT NULL, session TEXT NOT NULL, latest INTEGER NOT NULL, PRIMARY KEY (workspace, client, session)) STRICT, WITHOUT ROWID;
-- The account of each provider that Broam measures, and since when. Limits and readings are kept of these alone.
CREATE TABLE IF NOT EXISTS account (provider TEXT PRIMARY KEY, id TEXT NOT NULL, since INTEGER NOT NULL) STRICT;
-- The accounts from which a workspace uses a provider that Xolotl holds no account of, as its T3 Code server said, and from when until when it did.
CREATE TABLE IF NOT EXISTS workspace_account (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, provider TEXT NOT NULL, account TEXT NOT NULL,
  since INTEGER NOT NULL, since_number INTEGER NOT NULL, until INTEGER, until_number INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS account_of_workspace ON workspace_account (workspace, provider);
CREATE TABLE IF NOT EXISTS usage_limit (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, length INTEGER,
  -- Where the last settled period left off, as JSON: {at, readFrom, ended: {resetsAt, used}}, and what was learned until then: {since, stretches: [number], low: [{since, to, figure}]}.
  beginning TEXT, learned TEXT,
  -- When a reading that is kept first showed it with its length, and until when its intervals were gone through, each once.
  known INTEGER, reached INTEGER,
  PRIMARY KEY (provider, account, window)
) STRICT;
-- A reading that is not "kept" was taken since the last interval. The one that comes with the next interval takes its place. "known" is when Broam could have it first: before the end of the interval that it came with, or when a T3 Code server said it.
CREATE TABLE IF NOT EXISTS reading (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, at INTEGER NOT NULL,
  used REAL NOT NULL, resets_at INTEGER, kept INTEGER NOT NULL, known INTEGER NOT NULL,
  PRIMARY KEY (provider, account, window, at)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS reading_not_kept ON reading (provider, account, window, at) WHERE kept = 0;
-- Readings reported by T3 Code servers for providers Xolotl holds no account of, until the interval in which they arrived closes.
CREATE TABLE IF NOT EXISTS reported_reading (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, length INTEGER,
  at INTEGER NOT NULL, used REAL NOT NULL, resets_at INTEGER, known INTEGER NOT NULL,
  PRIMARY KEY (provider, account, window, at)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS held_reset (provider TEXT NOT NULL, expires_at INTEGER, count INTEGER NOT NULL) STRICT;
-- A period that is over and settled. It is written once, with what each conversation was charged in it and what that was for when the period ended. Nothing changes a row of it. "latest" is the last interval of what is added up.
CREATE TABLE IF NOT EXISTS period (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
  resets_at INTEGER NOT NULL, measured_from INTEGER NOT NULL, measured_to INTEGER NOT NULL,
  used REAL NOT NULL, before REAL NOT NULL, outside REAL, work_per_percent REAL,
  -- Of a week, the reserve at its end and what was left of that. NULL for one that was settled before Broam 0.2.0, which has no "period_budget" either.
  reserve REAL, reserve_left REAL,
  PRIMARY KEY (provider, account, window, end)
) STRICT;
CREATE TABLE IF NOT EXISTS period_charge (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, end INTEGER NOT NULL,
  latest INTEGER NOT NULL, workspace TEXT, client TEXT, session TEXT, model TEXT, owner TEXT, work_type TEXT, operator TEXT, work REAL NOT NULL, percent REAL NOT NULL,
  -- What of "percent" an allowance paid, and not the budget's share or a loan. Then what of that overrides paid, and whether a workflow or a scheduled task had begun the thread. Both are NULL before Broam 0.2.0.
  paid REAL NOT NULL, extra REAL, scheduled INTEGER,
  FOREIGN KEY (provider, account, window, end) REFERENCES period ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS charge_of_period ON period_charge (provider, account, window, end);
-- How each budget stood beside its epics when a week was settled, in the order of a page: its share, what it was charged, what overrides paid of that, what it borrowed and lent, and what of its share nobody used.
CREATE TABLE IF NOT EXISTS period_budget (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, end INTEGER NOT NULL,
  budget TEXT NOT NULL, name TEXT NOT NULL, product TEXT,
  share REAL NOT NULL, used REAL NOT NULL, extra REAL NOT NULL, borrowed REAL NOT NULL, lent REAL NOT NULL, expired REAL NOT NULL,
  FOREIGN KEY (provider, account, window, end) REFERENCES period ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS budget_of_period ON period_budget (provider, account, window, end);
-- Each interval of a weekly pool's open period as it stood when the interval was counted: in which period, how much of the pool was used, what all budgets together had borrowed, and who could lend what that grew by, as JSON: {budget: percent}. It is kept until the period is settled, because nobody can tell later who could lend then.
CREATE TABLE IF NOT EXISTS counted (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  period_start INTEGER NOT NULL, measured_from INTEGER NOT NULL, used REAL NOT NULL, loans REAL NOT NULL, lent TEXT NOT NULL,
  PRIMARY KEY (provider, account, window, interval)
) STRICT, WITHOUT ROWID;
-- What an allowance (an override, a ready release or a lender that came back) paid of a charge in an interval of an open period. It is never less later, also when the charge is.
CREATE TABLE IF NOT EXISTS paid (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  client TEXT, session TEXT, model TEXT, budget TEXT NOT NULL, kind TEXT NOT NULL, allowance TEXT, percent REAL NOT NULL,
  -- The same budget by its ID in "budget", and what was paid in US dollars. "usd" is NULL on a limit that is inside another, where the same payment stands too, and where nobody knows what a percent takes.
  budget_id TEXT, usd REAL
) STRICT;
CREATE INDEX IF NOT EXISTS paid_of_pool ON paid (provider, account, window, interval);
-- Each override that a person granted, with who, which thread, how much and when. "amount" is JSON: a number or "no-limit".
CREATE TABLE IF NOT EXISTS override (
  number INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE, change_id TEXT NOT NULL UNIQUE,
  workspace TEXT NOT NULL, thread TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  amount TEXT NOT NULL, at INTEGER NOT NULL,
  issuer TEXT NOT NULL, subject TEXT NOT NULL, name TEXT,
  withdrawn_at INTEGER, withdrawn_number INTEGER,
  -- What it may pay of combined capacity in all, in US dollars. What its "paid" rows have in "usd" is gone of that. NULL for "no-limit", and where nobody knows what a percent takes. Both are NULL for one that had ended before 0.3.0.
  usd REAL, expires_at INTEGER,
  -- 1 when the person confirmed that it may use what a time reservation keeps for another budget.
  confirms_reservations INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX IF NOT EXISTS override_of_thread ON override (workspace, thread);
-- Each weekly pool that an override counts on, with its period when granted and what it paid once that period is settled.
CREATE TABLE IF NOT EXISTS override_pool (
  override_id TEXT NOT NULL REFERENCES override(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL,
  period_start INTEGER NOT NULL, until INTEGER NOT NULL, settled_used REAL,
  PRIMARY KEY (override_id, provider, account, window)
) STRICT;
CREATE INDEX IF NOT EXISTS override_of_pool ON override_pool (provider, account, window);
-- The budget that may borrow of combined capacity, under an empty "pool", as JSON: {budget, since, usedAt, passed: [budget]}.
CREATE TABLE IF NOT EXISTS borrower (pool TEXT PRIMARY KEY, borrower TEXT NOT NULL) STRICT;
-- "silent_since" is since when its T3 Code server has not answered, or NULL.
CREATE TABLE IF NOT EXISTS workspace (id TEXT PRIMARY KEY, joined_at INTEGER NOT NULL, removed_at INTEGER, silent_since INTEGER) STRICT;
-- Each time that a workspace joined, with the digest of its token and everything that came with it. The first that is left is in effect. The first use of a token deletes those before it, and puts what came with it into effect.
CREATE TABLE IF NOT EXISTS joining (
  number INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, address TEXT NOT NULL, session TEXT NOT NULL, clients TEXT NOT NULL
) STRICT;
-- Whose each client key was, and when. "until" is NULL for a key that its workspace still has.
CREATE TABLE IF NOT EXISTS client_key (
  client TEXT NOT NULL, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  since INTEGER NOT NULL, since_number INTEGER NOT NULL, until INTEGER, until_number INTEGER
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS client_key_owner ON client_key (client) WHERE until IS NULL;
-- Each removal of a workspace, with its action order number, when it happened, until which interval end its open-period charges are written down, and when/at which order number it was undone or rejoined.
CREATE TABLE IF NOT EXISTS workspace_removal (
  change TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  number INTEGER NOT NULL, at INTEGER NOT NULL, settled_to INTEGER,
  undone_at INTEGER, undone_number INTEGER, rejoined_at INTEGER, rejoined_number INTEGER
) STRICT;
-- What a removed workspace used in open periods up to and including the interval in which it was removed, written down once.
CREATE TABLE IF NOT EXISTS removed_charge (
  change TEXT NOT NULL REFERENCES workspace_removal ON DELETE CASCADE,
  interval INTEGER NOT NULL, client TEXT NOT NULL, session TEXT NOT NULL,
  workspace TEXT NOT NULL, thread TEXT, owner TEXT, work_type TEXT, operator TEXT, scheduled INTEGER,
  PRIMARY KEY (change, interval, client, session)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS project (workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL, name TEXT NOT NULL, repo TEXT, PRIMARY KEY (workspace, id)) STRICT;
CREATE TABLE IF NOT EXISTS thread_group (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS thread (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL,
  project TEXT NOT NULL, title TEXT NOT NULL, parent TEXT, thread_group TEXT,
  latest_run TEXT, latest_run_at INTEGER, sessions_read_for TEXT,
  provider_instance TEXT, model TEXT,
  -- Whether a workflow's start or a scheduled task of T3 Code began it, or NULL while nobody has looked.
  scheduled INTEGER,
  PRIMARY KEY (workspace, id)
) STRICT;
-- The last model that a thread had on each provider, so offering another provider names what it used there before.
CREATE TABLE IF NOT EXISTS thread_model (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, provider TEXT NOT NULL,
  provider_instance TEXT NOT NULL, model TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, provider),
  FOREIGN KEY (workspace, thread) REFERENCES thread ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
-- Moves of a held thread to another provider: by a person ("person") or by Broam itself ("auto"), ordered by shared action number.
CREATE TABLE IF NOT EXISTS thread_move (
  number INTEGER PRIMARY KEY,
  workspace TEXT NOT NULL, thread TEXT NOT NULL, kind TEXT NOT NULL,
  change_id TEXT UNIQUE, held_run TEXT NOT NULL,
  from_provider TEXT NOT NULL, from_account TEXT NOT NULL, from_window TEXT NOT NULL,
  from_period_start INTEGER, from_until INTEGER,
  to_provider TEXT NOT NULL, to_account TEXT NOT NULL, to_window TEXT NOT NULL,
  to_instance TEXT NOT NULL, to_model TEXT NOT NULL,
  at INTEGER NOT NULL, text TEXT NOT NULL,
  issuer TEXT, subject TEXT, name TEXT,
  ran_at INTEGER, ended_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS thread_move_of_thread ON thread_move (workspace, thread, number);
CREATE UNIQUE INDEX IF NOT EXISTS thread_move_active ON thread_move (workspace, thread, held_run) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS thread_move_change ON thread_move (change_id) WHERE change_id IS NOT NULL;
-- Questions asking an agent what a message will take, ordered by shared action number. Later fields (ask_run, ask_began_at, answered_at, answer) hold history for display and reserve accounting only and never decide anything.
CREATE TABLE IF NOT EXISTS thread_need (
  number INTEGER PRIMARY KEY,
  workspace TEXT NOT NULL, thread TEXT NOT NULL,
  change_id TEXT NOT NULL UNIQUE,
  held_run TEXT, message_id TEXT NOT NULL,
  provider TEXT NOT NULL, instance TEXT NOT NULL, model TEXT NOT NULL,
  at INTEGER NOT NULL,
  issuer TEXT NOT NULL, subject TEXT NOT NULL, name TEXT,
  ask_run TEXT, ask_began_at INTEGER, answered_at INTEGER, answer TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS thread_need_of_thread ON thread_need (workspace, thread, number);
-- Whose each conversation is, and since when that is known. The last that is known of one counts.
CREATE TABLE IF NOT EXISTS thread_session (workspace TEXT NOT NULL, session TEXT NOT NULL, thread TEXT NOT NULL, since INTEGER NOT NULL, since_number INTEGER NOT NULL, PRIMARY KEY (workspace, session, thread), FOREIGN KEY (workspace, thread) REFERENCES thread ON DELETE CASCADE) STRICT;
-- Each change, once: the person who made it, or nobody for the end of an epic that a workspace reported, when, whether it set a limit or revised the division, what it was answered, and what it replaced, which is kept until "kept_until".
CREATE TABLE IF NOT EXISTS change (id TEXT PRIMARY KEY, action TEXT NOT NULL, at INTEGER NOT NULL, issuer TEXT, subject TEXT, name TEXT, sets_limit INTEGER NOT NULL, revises INTEGER NOT NULL, answer TEXT NOT NULL, replaced TEXT, kept_until INTEGER NOT NULL, undone_by TEXT) STRICT;
CREATE INDEX IF NOT EXISTS change_undoable ON change (kept_until) WHERE replaced IS NOT NULL;
-- Each time that an epic was finished, for good, because a report can be sent again at any time. "name" is what it was called then, and "returned" the share that it had, as JSON. The last three are those of the report, or NULL for a person's change.
CREATE TABLE IF NOT EXISTS finish (change TEXT PRIMARY KEY REFERENCES change DEFERRABLE INITIALLY DEFERRED, epic TEXT NOT NULL, name TEXT NOT NULL, returned TEXT, is_dismissed INTEGER NOT NULL, workspace TEXT, thread TEXT, report TEXT) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS finish_of_report ON finish (workspace, report) WHERE report IS NOT NULL;
-- What people set, as JSON: one row for each thing that is changed and undone by itself, with the change that it comes from. What was taken away is NULL.
CREATE TABLE IF NOT EXISTS setting (name TEXT PRIMARY KEY, value TEXT, change TEXT NOT NULL) STRICT;
-- Everything that says what threads are for, in the order in which it happened. What each was for in an interval follows from it, and is worked out when it is asked for.
CREATE TABLE IF NOT EXISTS label_event (
  number INTEGER PRIMARY KEY, at INTEGER NOT NULL,
  -- "said": a thread itself is said to be for something. "part" is what of its label, and "value" is NULL when that was taken away. A thread can be labelled before Broam has seen it.
  -- "placed": T3 Code has a thread somewhere. "value" is JSON: {project, parent, group}.
  -- "covered": a source got a budget. "part" is the source's key, and "value" the budget, or NULL for none.
  -- "moved": a person moved a thread's present period to what it is for.
  kind TEXT NOT NULL, workspace TEXT, thread TEXT, part TEXT, value TEXT,
  -- Of what covers a source, whether it holds for all of the period in which it happened, and the change of a person that it comes from.
  whole INTEGER, change TEXT,
  -- Who said or moved it, as JSON: a person, or {workspace}. When undone, "undone_at" and "undone_number" record when and in what order that happened.
  by TEXT, undone_at INTEGER, undone_number INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS label_event_of_change ON label_event (change) WHERE change IS NOT NULL;
CREATE INDEX IF NOT EXISTS label_said ON label_event (workspace, thread, part, number) WHERE kind = 'said';
-- Workflows that have named themselves in a start, with the workspace and owner of their last start, ordered by shared action number.
CREATE TABLE IF NOT EXISTS workflow (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  workflow TEXT NOT NULL,
  owner TEXT NOT NULL,
  at INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (workspace, workflow)
) STRICT, WITHOUT ROWID;
-- Each value that a pool's promotion and an epic's estimate had, by the name of the setting, as JSON, in their order. Each counts from "at" until the next of its name, and NULL takes it away. What was counted before then went without it.
CREATE TABLE IF NOT EXISTS recorded (number INTEGER PRIMARY KEY, name TEXT NOT NULL, value TEXT, at INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS recorded_of_name ON recorded (name, number);
CREATE TABLE IF NOT EXISTS state (name TEXT PRIMARY KEY, value INTEGER) STRICT;
-- Secrets generated once for this store, such as the HMAC key that derives opaque caller keys.
CREATE TABLE IF NOT EXISTS secret (name TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT;
${BUDGET_TABLES}${FIRST_BUDGET}`;
/** A change of a table above also needs a migration here, as `Tables` says. */
export const TABLES: Tables = { name: "broam.db", mark: 0x42726d53, schema: SCHEMA, migrations: [
  // 0.2.0: how budgets stood at the end of a week, what was scheduled, and since when a workspace is silent.
  `ALTER TABLE period ADD COLUMN reserve REAL;
   ALTER TABLE period ADD COLUMN reserve_left REAL;
   ALTER TABLE period_charge ADD COLUMN extra REAL;
   ALTER TABLE period_charge ADD COLUMN scheduled INTEGER;
   CREATE TABLE period_budget (
     provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, end INTEGER NOT NULL,
     budget TEXT NOT NULL, name TEXT NOT NULL, product TEXT,
     share REAL NOT NULL, used REAL NOT NULL, extra REAL NOT NULL, borrowed REAL NOT NULL, lent REAL NOT NULL, expired REAL NOT NULL,
     FOREIGN KEY (provider, account, window, end) REFERENCES period ON DELETE CASCADE
   ) STRICT;
   CREATE INDEX budget_of_period ON period_budget (provider, account, window, end);
   ALTER TABLE workspace ADD COLUMN silent_since INTEGER;
   ALTER TABLE removed_charge ADD COLUMN scheduled INTEGER;
   ALTER TABLE thread ADD COLUMN scheduled INTEGER;`,
  // 0.3.0: budgets with IDs, in US dollars of all providers together.
  (db, { now }) => takeStore(db, now),
] };

/** For how long intervals, readings and what belongs to them are kept, which is as long as Xolotl has its requests. An open period keeps those that it needs for longer. */
export const KEPT = 90 * DAY;

/** The state that has the time of a pool's first reading. */
const firstReadingOf = ({ provider, account, window }: Pool): `first-reading ${string}` => `first-reading ${provider}/${account}/${window}`;

/** The state that has the row of a held reset of which Broam knows what it refills. The windows follow as JSON. */
const REFILLS = "reset-refills";

export interface HeldReset {
  readonly provider: Limit["provider"];
  readonly expiresAt: Seconds | null;
  readonly count: number;
  /** The names of the usage windows that one refills, or `null` when nobody knows. */
  readonly refills: readonly string[] | null;
}

/** A limit with what the provider said about it. */
export interface LimitReading extends Limit, Reading {}

/** A thread as T3 Code lists it. */
export interface Thread {
  readonly workspace: string;
  readonly id: string;
  readonly project: string;
  readonly title: string;
  readonly parent: string | null;
  readonly group: { readonly id: string; readonly name: string } | null;
  /** Which run is the latest, and whether it is in progress. Another value means that there can be a conversation that was not there before. */
  readonly latestRun: string | null;
  readonly latestRunAt: Seconds | null;
  /** What the thread is set to in T3 Code, when known. */
  readonly model?: { readonly instance: string; readonly model: string } | null;
}

export type KnownThread = Pick<Thread, "workspace" | "id" | "project" | "title" | "parent" | "model"> & { readonly group: string | null };

export interface Project {
  readonly workspace: string;
  readonly id: string;
  readonly name: string;
  /** Its repository, or `null` when nothing said it. */
  readonly repo?: string | null;
}

export const WORKSPACE_HELD = (workspace: string): string => `workspace:${workspace}:held`;
export const WORKSPACE_REMOVED = (workspace: string): string => `workspace:${workspace}:removed`;

/** The settings that hold a pool's expected reset and promotion. */
export const EXPECTED_RESET = (pool: PoolId): string => `expected-reset:${pool}`;
export const PROMOTION = (pool: PoolId): string => `promotion:${pool}`;
/** The setting that marks work as ready, and the one that holds the order of all of it. */
export const READY = (item: ReadyItemId): string => `ready:${item}`;
export const READY_ORDER = "ready-order";
/** The setting that holds an epic's estimate. */
export const ESTIMATE = (owner: Owner): string => `estimate:${owner}`;
/** The setting that says how an epic ended: "finished", by the change that set it, or "kept-open" once a person has put it back after an agent had finished it. */
export const END = (epic: Owner): string => `end:${epic}`;

/** For how long most changes can be undone. */
export const UNDOABLE = 10 * MINUTE;

/** Something that counts from when it was recorded until something took its place. */
export interface Since {
  readonly at: Seconds;
  readonly goneAt: Seconds | null;
}

/** What is kept for as long as removing a workspace can be undone. */
export interface RemovedWorkspace {
  readonly at: Seconds;
  /** The client keys that the workspace held at that moment. */
  readonly clients: readonly string[];
}

export interface Workspace {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  /** Whether budgets hold it, or a person set it to be measured only. */
  readonly held: boolean;
  readonly joinedAt: Seconds;
  readonly clients: readonly string[];
}

/** A recorded removal of a workspace, with its action order number and when it was settled, undone, or rejoined. */
export interface WorkspaceRemoval {
  readonly number: number;
  readonly change: string;
  readonly workspace: string;
  readonly at: Seconds;
  readonly settledTo: Seconds | null;
  readonly undoneAt: Seconds | null;
  readonly undoneNumber: number | null;
  readonly rejoinedAt: Seconds | null;
  readonly rejoinedNumber: number | null;
}

/** What a removed workspace used in one interval, written down once when its removal was settled. */
export interface RemovedCharge {
  readonly change: string;
  readonly interval: Seconds;
  readonly client: string;
  readonly session: string;
  readonly workspace: string;
  readonly thread: string | null;
  readonly purpose: Purpose;
  /** Whether a workflow or a scheduled task had begun the thread. */
  readonly scheduled: boolean;
}

/** What a workspace sends when it joins, with what Broam made for it. */
export interface Joining {
  readonly workspace: string;
  readonly name: string;
  readonly address: string;
  readonly clients: readonly string[];
  /** The digest of its token. */
  readonly token: string;
  /** Its T3 Code session, as its client wrote it. */
  readonly session: string;
}

/** A person as Kiroshi signed them in. */
export interface Person {
  readonly issuer: string;
  readonly subject: string;
  readonly name: string | null;
}

/** A change that a person made, or a workspace with the report that an epic is finished. */
export interface Change {
  readonly id: string;
  readonly action: string;
  readonly at: Seconds;
  /** `null` for a workspace's. */
  readonly by: Person | null;
  /** Whether it set a share or the reserve. In Broam 0.1 that was so of a limit by type of work too. */
  readonly setsLimit: boolean;
  /** Whether it revised the division of the week. */
  readonly revises: boolean;
  readonly answer: Readonly<Record<string, unknown>>;
  /** What it replaced, or `null` for one that cannot be undone, or no longer. */
  readonly replaced: readonly Replaced[] | null;
  /** Until when what it replaced is kept. */
  readonly keptUntil: Seconds;
  readonly undoneBy: string | null;
}

/** An epic's end, for as long as Broam has its store. */
export interface Finish {
  /** The change that it is. */
  readonly change: string;
  readonly epic: Owner;
  /** What it was called then. */
  readonly name: string;
  /** The share that it had, or `null` when it had none. */
  readonly returned: Shared | null;
  /** The report that finished it, or `null` for a person's change. */
  readonly report: { readonly workspace: string; readonly thread: string; readonly id: string } | null;
}
/** A share with those of single pools. */
export interface Shared {
  readonly share: Share;
  readonly only: readonly (readonly [PoolId, Share])[];
}
/** The same with what became of it. */
export interface StoredFinish extends Finish {
  readonly at: Seconds;
  /** The person whose change it was. */
  readonly by: Person | null;
  readonly undoUntil: Seconds;
  readonly isDismissed: boolean;
  readonly undoneAt: Seconds | null;
}

/** A setting as it was before a change, with the change that it came from. `null` for one that was not there. */
export interface Replaced {
  readonly name: string;
  readonly before: { readonly value: unknown; readonly change: string } | null;
}

export const LABEL_PARTS = ["owner", "work-type", "operator"] as const;
export type LabelPart = (typeof LABEL_PARTS)[number];
/** What some work was for. */
export type Purpose = Readonly<Record<LabelPart, string | null>>;
/** A charge of a period that is settled, with what it was for when that ended. */
export type SettledCharge = Charge & Purpose & { /** Whether a workflow or a scheduled task had begun its thread. */ readonly scheduled?: boolean };
export type SettledPeriod = Omit<MeasuredPeriod, "charges"> & { readonly charges: readonly SettledCharge[] };

/** A settled period as a whole: when it was, and how much of the pool was used in it, before Broam measured it and outside of any workspace. */
export interface FinishedPeriod extends Pool {
  readonly start: Seconds;
  readonly end: Seconds;
  readonly used: number;
  readonly before: number;
  /** `null` when it was not known. */
  readonly outside: number | null;
  /** The reserve at its end and what was left of that. `null` for one that was settled before Broam 0.2.0. */
  readonly reserve: number | null;
  readonly reserveLeft: number | null;
}
/** What all of one kind was charged in a settled period. */
export interface ChargedIn {
  readonly name: string | null;
  /** Whether a workflow or a scheduled task had begun it. That is `false` too where nobody knows, before Broam 0.2.0. */
  readonly scheduled: boolean;
  readonly percent: number;
  /** What of that overrides paid. `null` where nobody knows. */
  readonly extra: number | null;
}

/** Where T3 Code has a thread: its project, the thread that started it, and its group. */
export type Place = Pick<KnownThread, "project" | "parent" | "group">;
/** Who said something of a thread: a person, or a workspace by its token. */
export type Speaker = Person | { readonly workspace: string };

/** Something that says what threads are for. */
export type LabelEvent =
  | { readonly kind: "said"; readonly workspace: string; readonly thread: string; readonly part: LabelPart; readonly value: string | null; readonly by: Speaker }
  | { readonly kind: "placed"; readonly workspace: string; readonly thread: string; readonly place: Place }
  /** `isWhole` says whether it holds for all of the period in which it happened, and `change` which one of a person it is undone with. */
  | { readonly kind: "covered"; readonly source: string; readonly budget: string | null; readonly isWhole: boolean; readonly change: string | null }
  | { readonly kind: "moved"; readonly workspace: string; readonly thread: string; readonly by: Speaker };
type Without<Event, Key extends string> = Event extends unknown ? Omit<Event, Key> : never;
/** An event as far as it says what something was for, without who said it. */
export type KnownEvent = Without<LabelEvent, "by">;
/** A recorded label event, with its order number, when it happened, and when/in what order its change was undone, if ever. */
export type RecordedLabelEvent = KnownEvent & { readonly number: number; readonly at: Seconds; readonly undoneAt: Seconds | null; readonly undoneNumber: number | null };

/** An account that Broam measures, and since when. */
export interface Account {
  readonly provider: KnownProvider;
  readonly id: string;
  readonly since: Seconds;
}

type Pool = Pick<Limit, "provider" | "account" | "window">;

/** An interval of a weekly pool's open period as it stood when it was counted. */
export interface Counted {
  readonly interval: Seconds;
  /** The period that it was counted in, by its start, and from when that was measured. */
  readonly start: Seconds;
  readonly from: Seconds;
  /** How much of the pool was used once it was over. */
  readonly used: number;
  /** What all budgets together had borrowed then. */
  readonly loans: number;
  /** Who lent what that had grown by since the interval before. */
  readonly lent: ReadonlyMap<BudgetId, number>;
}
/** Whose a conversation is, and since when that is known. */
export interface KnownSession {
  readonly workspace: string;
  readonly session: string;
  readonly thread: string;
  readonly since: Seconds;
  readonly sinceNumber: number;
}
/** Which kind of allowance paid for a charge. */
export type AllowanceKind = "override" | "need" | "windfall" | "release" | "returning";
/** What an allowance paid of one charge. */
export interface PaidBack extends Pick<Charge, "interval" | "client" | "session" | "model"> {
  readonly budget: BudgetId;
  readonly kind: AllowanceKind;
  /** The ID of the override or ready release that paid, or `null` for a returning lender. */
  readonly allowance: string | null;
  readonly percent: number;
}

/** One weekly pool that an override counts on. */
export interface OverridePool {
  readonly provider: KnownProvider;
  readonly account: string;
  readonly window: string;
  readonly periodStart: Seconds;
  readonly until: Seconds;
  /** What this override paid on this pool once its period was settled, or `null` while that is open. */
  readonly settledUsed: number | null;
}

/** One workflow that has named itself in a start, with the owner of its last start. */
export interface StoredWorkflow {
  readonly workspace: string;
  readonly workflow: string;
  readonly owner: Owner;
  readonly at: Seconds;
  readonly number: number;
}

/** One question asking a thread's coding agent what a message will take, as kept in the store. Later history fields are for showing and reserve paying only, and never decide anything. */
export interface StoredNeed {
  readonly number: number;
  readonly workspace: string;
  readonly thread: string;
  readonly changeId: string;
  /** Held run ID for a held-thread press, or `null` for a draft press where Kiroshi sends `messageId`. */
  readonly heldRun: string | null;
  readonly messageId: string;
  readonly provider: KnownProvider;
  readonly instance: string;
  readonly model: string;
  readonly at: Seconds;
  readonly by: Person;
  /** Run ID of the question turn once observed in T3 Code, for display/paying history only. */
  readonly askRun: string | null;
  /** When the question turn began (seconds), for reserve accounting only. */
  readonly askBeganAt: Seconds | null;
  /** When the agent's answer was read from T3 Code, for display/paying history only. */
  readonly answeredAt: Seconds | null;
  /** Parsed bounded estimate (`requests`, `tasks`, or `none`), for display only. */
  readonly answer: ParsedNeed | null;
}

/** One move of a held thread to another provider, as kept in the store. */
export interface StoredMove {
  readonly number: number;
  readonly workspace: string;
  readonly thread: string;
  readonly kind: "person" | "auto";
  readonly changeId: string | null;
  readonly heldRun: string;
  readonly from: { readonly provider: KnownProvider; readonly account: string; readonly window: string; readonly periodStart: Seconds | null; readonly until: Seconds | null };
  readonly to: { readonly provider: KnownProvider; readonly account: string; readonly window: string; readonly instance: string; readonly model: string };
  readonly at: Seconds;
  readonly text: string;
  readonly by: Person | null;
  /** When Broam observed evidence that this move's run began in T3 Code, or `null` until observed. */
  readonly ranAt: Seconds | null;
  /** When this move ended without running (archive, delete, workspace removal, or closed/superseded before dispatch), or `null`. */
  readonly endedAt: Seconds | null;
}

/** One override that a person granted, as kept in the store. */
export interface StoredOverride {
  readonly number: number;
  readonly id: OverrideId;
  readonly changeId: string;
  readonly workspace: string;
  readonly thread: string;
  readonly provider: KnownProvider;
  readonly model: string;
  readonly amount: Amount;
  readonly at: Seconds;
  readonly by: Person;
  readonly withdrawnAt: Seconds | null;
  readonly withdrawnNumber: number | null;
  readonly pools: readonly OverridePool[];
  /** What it may pay of combined capacity in all, in US dollars. `null` without a limit, and where nobody knew what capacity there is. */
  readonly usd: number | null;
  /** `null` for one that had ended before 0.3.0. */
  readonly expiresAt: Seconds | null;
  /** Whether the person confirmed that it may use what a time reservation keeps for another budget. */
  readonly confirmsReservations: boolean;
}

export interface NewOverride extends Omit<StoredOverride, "number" | "id" | "withdrawnAt" | "withdrawnNumber" | "pools"> {
  readonly pools: readonly Omit<OverridePool, "settledUsed">[];
}

/** A use as Xolotl gives it: `account` is `null` where Xolotl holds none for the provider. Whose it is, the store finds. */
export type Used = Omit<Usage, "account" | "workspace"> & { readonly account: string | null };
/** The providers whose accounts Xolotl holds, so that a request without one was not made from a subscription. */
const HELD_BY_XOLOTL: ReadonlySet<string> = new Set(["claude", "codex"]);

/** The first Monday 00:00 UTC at a time or after it. 1970 began on a Thursday. */
const weekFrom = (at: Seconds): Seconds => Math.ceil((at - 4 * DAY) / WEEK) * WEEK + 4 * DAY;

/** For how long a workspace removal stays undoable, during which its Antigravity account stays open so an undo restores it intact. */
const REMOVAL_UNDOABLE = 10 * MINUTE;
/** When a `usage` row's account became known for a provider whose accounts Xolotl does not hold (by its client key, workspace account, or undone removal). */
const NAMED_AT = `max(
  coalesce((SELECT min(since) FROM client_key AS key WHERE key.client = usage.client AND key.workspace = usage.workspace AND (until IS NULL OR until > start)), 0),
  coalesce((SELECT min(since) FROM workspace_account AS own WHERE own.workspace = usage.workspace AND own.provider = usage.provider AND (until IS NULL OR until >= start + ${INTERVAL})), 0),
  coalesce((SELECT max(undone_at) FROM workspace_removal WHERE workspace = usage.workspace AND at <= start AND undone_at IS NOT NULL), 0))`;

/** What of a table belongs to a pool and to no period of it that is settled. */
const OPEN_IN = (table: string): string => `provider = ? AND account = ? AND window = ? AND interval >= coalesce((SELECT max(end) FROM period WHERE period.provider = ${table}.provider AND period.account = ${table}.account AND period.window = ${table}.window), 0)`;

/** What one use was: whose, and when. */
export type PrunedUse = Pick<UsageIn, "interval" | "workspace" | "session" | "provider" | "model">;
/** Gives the ID of the budget that a use counts in. */
export type PrunedFor = (use: PrunedUse) => string;

/** The charges of a settled period that are written as one row each. */
const addedUp = (charges: readonly SettledCharge[]): SettledCharge[] => summed(charges, (one) => `${one.owner}\n${one["work-type"]}\n${one.operator}\n${one.scheduled ?? false}`);

/** What was measured, what people set, and what T3 Code's servers have. One connection writes it, and others can read it meanwhile. */
export class Store {
  readonly #db: Database;
  /** What is kept for the budgets, the types of work and the report of 0.3. */
  readonly books: Books;
  #callerSecret: Uint8Array | undefined;

  constructor(folder: string | null, access: Exclude<Access, "alone"> = "write", now?: () => Seconds) {
    if (folder !== null) mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.#db = new Database(folder, TABLES, access, now);
    this.books = new Books(this.#db);
    if (access === "write") this.#run("INSERT INTO secret VALUES ('caller', ?) ON CONFLICT DO NOTHING", randomBytes(32));
  }

  /** An opaque key for a signed-in person, derived via HMAC-SHA256 with this store's secret. Constant across restarts, distinct across people, and unguessable without the store secret. */
  callerKey({ issuer, subject }: Pick<Person, "issuer" | "subject">): string {
    if (this.#callerSecret === undefined) {
      const value = this.#get("SELECT value FROM secret WHERE name = 'caller'")?.["value"];
      if (!(value instanceof Uint8Array)) throw new Error("Store has no caller secret.");
      this.#callerSecret = value;
    }
    const hmac = createHmac("sha256", this.#callerSecret);
    for (const part of [issuer, subject]) {
      const bytes = Buffer.from(part, "utf8");
      const length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(bytes.length));
      hmac.update(length);
      hmac.update(bytes);
    }
    return hmac.digest("base64url");
  }

  /** The present revision of the division of the week. */
  divisionRevision(): number {
    return (this.#get("SELECT value FROM state WHERE name = 'division-revision'")?.["value"] as number | undefined) ?? 0;
  }

  /** Raises the revision of the division of the week by one inside the active transaction. */
  bumpDivisionRevision(): number {
    return this.#get("INSERT INTO state VALUES ('division-revision', 1) ON CONFLICT DO UPDATE SET value = value + 1 RETURNING value")!["value"] as number;
  }

  /** Grows with each change of what is marked as ready and of its order. */
  readyRevision(): number {
    return (this.#get("SELECT value FROM state WHERE name = 'ready-revision'")?.["value"] as number | undefined) ?? 0;
  }

  close(): void {
    this.#db.close();
  }

  #run(sql: string, ...values: SQLInputValue[]): number {
    return this.#db.run(sql, ...values);
  }

  /** Allocates the next monotonic sequence number for ordering people's actions, label events, removals, undos, and joins independently of wall-clock seconds. */
  #nextNumber(): number {
    return this.#get("INSERT INTO state VALUES ('order', 1) ON CONFLICT DO UPDATE SET value = value + 1 RETURNING value")!["value"] as number;
  }
  #all(sql: string, ...values: SQLInputValue[]): Row[] {
    return this.#db.all(sql, ...values);
  }
  #get(sql: string, ...values: SQLInputValue[]): Row | undefined {
    return this.#db.get(sql, ...values);
  }

  /** Does all of it or nothing. */
  transaction<Result>(work: () => Result): Result {
    return this.#db.transaction(work);
  }

  // What was measured. Nothing of it is kept in memory here, so that what a caller reads is what was committed.

  /** Keeps a closed interval. One that is there already changes nothing. */
  recordInterval({ start, usage }: Interval<Used>): boolean {
    return this.transaction(() => {
      if (this.#run("INSERT INTO interval VALUES (?) ON CONFLICT DO NOTHING", start) === 0) return false;
      const owners = new Map<string, string | null>();
      const accounts = new Map<string, string>();
      for (const one of usage) {
        const { client, provider, session, model } = one;
        const workspace = client === null ? null : owners.getOrInsertComputed(client, () => this.#ownerAt(client, start));
        const account = one.account ?? (workspace === null ? "" : accounts.getOrInsertComputed(`${workspace}/${provider}`, () => this.#accountFrom(workspace, provider, start)));
        this.#run("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", start, provider, account, workspace, client, session, model, one.requests, one.tokens, one.price, one.unpricedTokens);
        if (model !== null) this.#run("INSERT INTO measured_model VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, unpriced_tokens = unpriced_tokens + excluded.unpriced_tokens", start - (start % HOUR), provider, model, one.requests, one.unpricedTokens);
        if (client !== null && session !== null) this.#run("INSERT INTO measured_session VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET latest = max(latest, excluded.latest)", workspace ?? "", client, session, start);
      }
      return true;
    });
  }

  /** The workspace that had a client key at a time. What was used before a workspace had it, and while no other did, is that workspace's too. */
  #ownerAt(client: string, at: Seconds): string | null {
    const owner = this.#get("SELECT workspace FROM client_key WHERE client = ?1 AND (until IS NULL OR until > ?2) ORDER BY since <= ?2 DESC, since, since_number LIMIT 1", client, at);
    return (owner?.["workspace"] as string | undefined) ?? null;
  }

  /** The account from which a workspace used a provider by the end of an interval, where its T3 Code server is all that can tell. What was used before that was known is taken to be of the first. With several, it is the one that is measured when that is among them. */
  #accountFrom(workspace: string, provider: string, start: Seconds): string {
    const at = endOf({ start }) - 1;
    let rows = this.#all("SELECT account, since FROM workspace_account WHERE workspace = ? AND provider = ? AND since <= ? AND (until IS NULL OR until > ?) ORDER BY since, since_number, account", workspace, provider, at, at) as unknown as { account: string; since: Seconds }[];
    if (rows.length === 0) rows = this.#all("SELECT account, since FROM workspace_account WHERE workspace = ? AND provider = ? AND since <= ? AND (until IS NULL OR until > ?) ORDER BY since, since_number, account", workspace, provider, at, start) as unknown as { account: string; since: Seconds }[];
    if (rows.length === 0) rows = this.#all("SELECT account, since FROM workspace_account WHERE workspace = ? AND provider = ? AND (until IS NULL OR until > ?) ORDER BY since, since_number, account", workspace, provider, at) as unknown as { account: string; since: Seconds }[];
    if (rows.length === 0) return "";
    const accounts = rows.filter(({ since }) => since <= Math.max(at, rows[0]!.since)).map(({ account }) => account);
    const measured = this.accountOf(provider as KnownProvider)?.id;
    return measured !== undefined && accounts.includes(measured) ? measured : (accounts[0] ?? "");
  }

  /** Keeps readings reported by a T3 Code server until the interval in which they arrived closes. */
  recordReportedReadings(readings: readonly LimitReading[], known: Seconds): void {
    this.transaction(() => {
      for (const { provider, account, window, length, at, used, resetsAt } of readings) {
        this.#run("INSERT INTO reported_reading VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", provider, account, window, length, at, used, resetsAt, known);
      }
    });
  }

  /** Reported readings of one account whose arrival time falls in `[since, until)`. */
  reportedReadings(provider: KnownProvider, account: string, since: Seconds, until: Seconds): (LimitReading & { readonly known: Seconds })[] {
    return this.#all("SELECT provider, account, window, length, at, used, resets_at AS resetsAt, known FROM reported_reading WHERE provider = ? AND account = ? AND known >= ? AND known < ? ORDER BY known, at", provider, account, since, Math.min(until, Number.MAX_SAFE_INTEGER)) as unknown as (LimitReading & { readonly known: Seconds })[];
  }

  /** Removes reported readings from before a closed interval end once that interval has been processed. */
  deleteReportedReadingsBefore(provider: KnownProvider, until: Seconds): void {
    this.#run("DELETE FROM reported_reading WHERE provider = ? AND known < ?", provider, until);
  }

  /** Keeps readings. One taken since the last interval is kept until an interval brings a later one, so that a time in which Broam was stopped leaves no other record than one in which it ran. */
  recordReadings(readings: readonly LimitReading[], isKept: boolean, known: Seconds): void {
    this.transaction(() => {
      for (const { provider, account, window, length, at, used, resetsAt } of readings) {
        // A reading from a period that is already settled (such as a delayed Antigravity reading after the account left and came back) must not reopen it.
        const settled = this.#get("SELECT max(start) AS start, max(end) AS end FROM period WHERE provider = ? AND account = ? AND window = ?", provider, account, window);
        const lastStart = settled?.["start"] as number | null | undefined;
        const lastEnd = settled?.["end"] as number | null | undefined;
        if ((lastStart != null && at < lastStart) || (lastEnd != null && resetsAt !== null && resetsAt <= lastEnd)) continue;
        this.#run("INSERT INTO usage_limit (provider, account, window, length) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET length = excluded.length WHERE excluded.length IS NOT NULL AND length IS NOT excluded.length", provider, account, window, length);
        if (isKept && length !== null) this.#run("UPDATE usage_limit SET known = ?1 WHERE provider = ?2 AND account = ?3 AND window = ?4 AND (known IS NULL OR known > ?1)", known, provider, account, window);
        this.#keepFirstReading({ provider, account, window }, at);
        if (isKept) this.#run("DELETE FROM reading INDEXED BY reading_not_kept WHERE provider = ? AND account = ? AND window = ? AND kept = 0 AND at <= ?", provider, account, window, at);
        else if (this.#get("SELECT 1 FROM reading WHERE provider = ? AND account = ? AND window = ? AND at >= ? AND kept = 1", provider, account, window, at) !== undefined) continue;
        this.#run("INSERT INTO reading VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", provider, account, window, at, used, resetsAt, isKept ? 1 : 0, known);
      }
    });
  }

  /**
   * What a provider's models did from a time until another through one account, in the order of the intervals. For a
   * provider whose accounts Xolotl does not hold, that includes what nothing says the account of, and also what was
   * another account's although nothing said so at the time, with when that became known.
   */
  usageOf({ provider, account }: Pick<Limit, "provider" | "account">, since: Seconds, until: Seconds = Infinity): UsageIn[] {
    // The same few names stand in very many rows, so each is kept once.
    const known = new Map<string, string>();
    const once = <Name extends SQLOutputValue | undefined>(name: Name): Name => (typeof name === "string" ? (known.getOrInsert(name, name) as Name) : name);
    const found: UsageIn[] = [];
    const numbers = new Map<UsageIn, number>();
    const to = Math.min(until, Number.MAX_SAFE_INTEGER);
    // One account at a time comes in the order of the index. SQLite would have to sort two.
    const of = (name: string): Iterable<Row> => this.#db.prepared("SELECT rowid AS number, * FROM usage WHERE provider = ? AND account = ? AND start >= ? AND start < ? ORDER BY start, rowid").iterate(provider, name, since, to);
    const isHeld = HELD_BY_XOLOTL.has(provider);
    const later = (): Iterable<Row> => this.#db.prepared(
      `SELECT * FROM (SELECT rowid AS number, *, ${NAMED_AT} AS named FROM usage WHERE provider = ? AND account NOT IN (?, '') AND start >= ? AND start < ?) WHERE named > start`,
    ).iterate(provider, account, since, to);
    for (const rows of isHeld ? [() => of(account)] : [() => of(account), () => of(""), later]) {
      for (const row of rows()) {
        const one: UsageIn = {
          interval: row["start"] as number,
          account: once(row["account"]) as string,
          workspace: once(row["workspace"]) as string | null,
          client: once(row["client"]) as string | null,
          session: once(row["session"]) as string | null,
          provider,
          model: once(row["model"]) as string | null,
          requests: row["requests"] as number,
          tokens: row["tokens"] as number,
          price: row["price"] as number,
          unpricedTokens: row["unpriced_tokens"] as number,
          ...(row["named"] === undefined ? {} : { named: row["named"] as number }),
        };
        found.push(one);
        if (!isHeld) numbers.set(one, row["number"] as number);
      }
    }
    // They come in the order in which they were kept, also when the account of some was filled in since, so that they add up to the same.
    return isHeld ? found : found.sort((one, other) => one.interval - other.interval || numbers.get(one)! - numbers.get(other)!);
  }

  /** How many accounts of a provider worked since a time beside one of them. */
  accountsBeside({ provider, account }: Pick<Limit, "provider" | "account">, since: Seconds): number {
    return this.#get("SELECT count(DISTINCT account) AS count FROM usage INDEXED BY usage_of_account WHERE provider = ? AND account NOT IN (?, '') AND start >= ? AND tokens > 0", provider, account, since)!["count"] as number;
  }

  /** The account of a provider that Broam measures now. */
  accountOf(provider: KnownProvider): Account | null {
    return (this.#get("SELECT provider, id, since FROM account WHERE provider = ?", provider) as unknown as Account | undefined) ?? null;
  }

  /** Begins to measure an account. Its pools are seen for the first time from then on. */
  beginAccount(provider: KnownProvider, id: string, since: Seconds): void {
    this.#run("INSERT INTO account VALUES (?, ?, ?)", provider, id, since);
  }

  /** Ends the measuring of an account that is gone. Its settled periods stay, and with them what everyone used in them. */
  endAccount({ provider, id }: Account, at: Seconds = Infinity, { budgetOf = this.recordedBudgets(), snapshot }: NonNullable<Parameters<Store["deleteBefore"]>[1]> = {}): void {
    this.transaction(() => {
      // The calendar weeks that are over are worked out with what is deleted here for the last time. In the one that goes on, what the account was used for is missing from the report from now on.
      const whole = Number.isFinite(at) ? weekFrom(at) - WEEK : 0;
      if (snapshot !== undefined) {
        snapshot(whole);
        this.#freezeWeeks(whole);
      }
      for (const table of ["reading", "usage_limit", "counted", "paid"]) this.#run(`DELETE FROM ${table} WHERE provider = ? AND account = ?`, provider, id);
      this.#run("DELETE FROM state WHERE substr(name, 1, length(?1)) = ?1", firstReadingOf({ provider, account: id, window: "" }));
      // When it comes back, or when nothing says whose something was by `at`, what is settled must not count again.
      if (HELD_BY_XOLOTL.has(provider)) {
        this.#deleteUsage("usage.provider = ? AND account = ?", [provider, id], budgetOf);
      } else {
        const before = Math.min(at, Number.MAX_SAFE_INTEGER);
        this.#deleteUsage(`usage.provider = ?1 AND start < ?3 AND (account IN (?2, '') OR ${NAMED_AT} >= ?3)`, [provider, id, before], budgetOf);
      }
      for (const [pool, entry] of this.expectedResets()) {
        if (pool.startsWith(`${provider}/`) && entry.account === id) this.#set(EXPECTED_RESET(pool), null, "account-ended", Math.min(at, Number.MAX_SAFE_INTEGER));
      }
      this.#clearHeldResets(provider);
      this.#run("DELETE FROM account WHERE provider = ?", provider);
    });
  }

  /** From which accounts a workspace uses a provider, as its T3 Code server says now. */
  setAccountsOf(workspace: string, provider: KnownProvider, accounts: readonly string[], now: Seconds): void {
    this.transaction(() => {
      if (!this.isJoined(workspace)) return;
      const order = this.#nextNumber();
      this.#run("UPDATE workspace_account SET until = ?, until_number = ? WHERE workspace = ? AND provider = ? AND until IS NULL AND account NOT IN (SELECT value FROM json_each(?))", now, order, workspace, provider, JSON.stringify(accounts));
      for (const account of accounts.toSorted()) this.#run("INSERT INTO workspace_account SELECT ?1, ?2, ?3, ?4, ?5, NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM workspace_account WHERE workspace = ?1 AND provider = ?2 AND account = ?3 AND until IS NULL)", workspace, provider, account, now, order);
      if (accounts.length > 0) this.#fillAccounts(workspace);
    });
  }

  /** Says of what a workspace used which account it was of, where nothing said it yet. */
  #fillAccounts(workspace: string): void {
    for (const { provider } of this.#all("SELECT DISTINCT provider FROM workspace_account WHERE workspace = ?", workspace)) {
      const starts = this.#all("SELECT DISTINCT start FROM usage WHERE provider = ? AND account = '' AND workspace = ?", provider!, workspace) as unknown as { start: Seconds }[];
      for (const { start } of starts) this.#run("UPDATE usage SET account = ? WHERE provider = ? AND account = '' AND start = ? AND workspace = ?", this.#accountFrom(workspace, provider as string, start), provider!, start, workspace);
      if (starts.length > 0) this.#noteFilled();
    }
  }

  /** The accounts of a provider that any joined T3 Code server names now, or named at a time (in the order they were first named). A workspace removal keeps its account open while undoable. */
  accountsNamed(provider: KnownProvider, at?: Seconds): string[] {
    if (at === undefined) {
      return this.#all("SELECT DISTINCT account FROM workspace_account JOIN workspace ON workspace.id = workspace_account.workspace WHERE workspace.removed_at IS NULL AND provider = ? AND until IS NULL ORDER BY account", provider).map(({ account }) => account as string);
    }
    return this.#all(
      `SELECT wa.account FROM workspace_account AS wa
       WHERE wa.provider = ?1 AND wa.since < ?2
         AND (
           wa.until IS NULL
           OR wa.until >= ?2
           OR EXISTS (
             SELECT 1 FROM workspace_removal AS r
             WHERE r.workspace = wa.workspace AND r.number = wa.until_number AND r.undone_at IS NULL
               AND ?2 <= r.at + ?3 AND (r.rejoined_at IS NULL OR r.rejoined_at >= ?2)
           )
         )
       GROUP BY wa.account ORDER BY min(wa.since), min(wa.since_number), wa.account`,
      provider, at, REMOVAL_UNDOABLE,
    ).map(({ account }) => account as string);
  }

  /** When an account stopped being named before a time, or `0` when none had stopped it. */
  accountEndedAt(provider: KnownProvider, account: string, until: Seconds): Seconds {
    const row = this.#get("SELECT max(until) AS ended FROM workspace_account WHERE provider = ?1 AND account = ?2 AND until IS NOT NULL AND until < ?3", provider, account, until);
    return (row?.["ended"] as number | null | undefined) ?? 0;
  }

  /** Counts how often something was filled in that was measured before, so that whoever read it knows to read it again. */
  #noteFilled(): void {
    this.setState("filled-in", (this.state("filled-in") ?? 0) + 1);
  }

  /** Each provider's models since the hour of a time, with their requests and whether all of those had a price. */
  modelsSince(since: Seconds): { readonly provider: string; readonly model: string; readonly requests: number; readonly hasPrice: boolean }[] {
    return this.#all("SELECT provider, model, sum(requests) AS requests, max(unpriced_tokens) = 0 AS priced FROM measured_model WHERE hour >= ? GROUP BY provider, model ORDER BY sum(requests) DESC, provider, model", since - (since % HOUR)).map(({ provider, model, requests, priced }) => ({
      provider: provider as string,
      model: model as string,
      requests: requests as number,
      hasPrice: priced === 1,
    }));
  }

  /** The limits that were found, in the order of their names. An earlier version also kept windows that are none. */
  limits(): Limit[] {
    return this.#windows().filter(isLimit);
  }

  #windows(): Limit[] {
    return this.#all("SELECT provider, account, window, length FROM usage_limit ORDER BY provider, length, window") as unknown as Limit[];
  }

  /** The readings of a pool since a time, in the order in which they were taken: only those that stay, or also those since the last interval. */
  readingsOf({ provider, account, window }: Pool, since: Seconds = 0, which: "all" | "kept" = "all"): Reading[] {
    return this.#all("SELECT at, used, resets_at AS resetsAt FROM reading WHERE provider = ? AND account = ? AND window = ? AND at >= ? AND kept >= ? ORDER BY at", provider, account, window, since, which === "kept" ? 1 : 0) as unknown as Reading[];
  }

  /** The readings of a pool since a time that stay, each with when it was known. */
  knownReadings({ provider, account, window }: Pool, since: Seconds): (Reading & { readonly known: Seconds })[] {
    return this.#all("SELECT at, used, resets_at AS resetsAt, known FROM reading WHERE provider = ? AND account = ? AND window = ? AND at >= ? AND kept = 1 ORDER BY at", provider, account, window, since) as unknown as (Reading & { known: Seconds })[];
  }

  /** When a pool was known first, and until when its intervals were gone through. */
  knownSince({ provider, account, window }: Pool): { readonly known: Seconds | null; readonly reached: Seconds | null } {
    return this.#get("SELECT known, reached FROM usage_limit WHERE provider = ? AND account = ? AND window = ?", provider, account, window) as unknown as { known: Seconds | null; reached: Seconds | null };
  }

  setReached({ provider, account, window }: Pool, reached: Seconds): void {
    this.#run("UPDATE usage_limit SET reached = ? WHERE provider = ? AND account = ? AND window = ?", reached, provider, account, window);
  }

  /** When a pool was read for the first time, also when that reading was not kept. */
  firstReadingAt(pool: Pool): Seconds | null {
    const { provider, account, window } = pool;
    // A file of a version that did not note it has only the readings.
    return this.state(firstReadingOf(pool)) ?? this.#get("SELECT min(at) AS at FROM reading WHERE provider = ? AND account = ? AND window = ?", provider, account, window)!["at"] as number | null;
  }

  /** Notes the time of a pool's first reading apart from the readings, because one that is not kept is gone with the next interval. */
  #keepFirstReading(pool: Pool, at: Seconds): void {
    const noted = this.state(firstReadingOf(pool));
    if (noted === null || at < noted) this.setState(firstReadingOf(pool), Math.min(at, this.firstReadingAt(pool) ?? at));
  }

  #clearHeldResets(provider: Limit["provider"]): void {
    this.#run("DELETE FROM held_reset WHERE provider = ?", provider);
    this.#run("DELETE FROM state WHERE substr(name, 1, length(?1)) = ?1", `${REFILLS} ${provider} `);
  }

  /** Puts these in the place of all that a provider had. What each refills is in the state, so that an older Broam can still use the file. Until the provider's list is read again, it can stay beside another reset with the same expiry that an older one wrote. Nothing is due before that. */
  setHeldResets(provider: Limit["provider"], resets: readonly Omit<HeldReset, "provider">[]): void {
    this.transaction(() => {
      this.#clearHeldResets(provider);
      for (const { expiresAt, count, refills } of resets) {
        this.#run("INSERT INTO held_reset VALUES (?, ?, ?)", provider, expiresAt, count);
        if (refills !== null) this.setState(`${REFILLS} ${provider} ${expiresAt ?? "never"} ${JSON.stringify(refills)}`, this.#get("SELECT last_insert_rowid() AS id")!["id"] as number);
      }
    });
  }

  heldResets(): HeldReset[] {
    return this.#all(
      `SELECT provider, expires_at AS expiresAt, count, substr(name, length(wanted) + 1) AS refills
       FROM (SELECT rowid AS id, *, ? || ' ' || provider || ' ' || coalesce(expires_at, 'never') || ' ' AS wanted FROM held_reset)
       LEFT JOIN state ON value = id AND substr(name, 1, length(wanted)) = wanted
       ORDER BY provider, expires_at IS NULL, expires_at, refills`,
      REFILLS,
    ).map((row) => ({ ...(row as unknown as HeldReset), refills: row["refills"] === null ? null : (JSON.parse(row["refills"] as string) as string[]) }));
  }

  /** Where the last settled period of a pool left off. */
  settledUntil({ provider, account, window }: Pool): { readonly beginning: Beginning | null; readonly learned: Learned | null } {
    const row = this.#get("SELECT beginning, learned FROM usage_limit WHERE provider = ? AND account = ? AND window = ?", provider, account, window);
    const read = <Value>(text: SQLOutputValue | undefined): Value | null => (typeof text === "string" ? (JSON.parse(text) as Value) : null);
    return { beginning: read<Beginning>(row?.["beginning"]), learned: read<Learned>(row?.["learned"]) };
  }

  /** Writes a period that is over, once, with what each charge was for and where the next period goes on from. Nothing of it is worked out again. */
  settle({ provider, account, window }: Pool, { period, next, learned }: Omit<EndedPeriod, "period"> & { readonly period: SettledPeriod }, stood: StoodAll | null): void {
    const { start, end, resetsAt, from, to, divided, before, outside, workPerPercent } = period;
    this.transaction(() => {
      this.#run("INSERT INTO period VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", provider, account, window, start, end, resetsAt, from, to, divided, before, outside, workPerPercent, stood?.reserve ?? null, stood?.reserveLeft ?? null);
      for (const { interval, workspace, client, session, model, owner, "work-type": type, operator, work, percent, paid = 0, extra = 0, scheduled = false } of addedUp(period.charges)) {
        this.#run("INSERT INTO period_charge VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", provider, account, window, end, interval, workspace, client, session, model, owner, type, operator, work, percent, paid, extra, scheduled ? 1 : 0);
      }
      for (const { budget, name, product, share, used, extra, borrowed, lent, expired } of stood?.budgets ?? []) {
        this.#run("INSERT INTO period_budget VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", provider, account, window, end, budget, name, product, share, used, extra, borrowed, lent, expired);
      }
      this.#run(
        `UPDATE override_pool
         SET settled_used = coalesce((
           SELECT sum(percent) FROM paid
           WHERE paid.provider = override_pool.provider AND paid.account = override_pool.account AND paid.window = override_pool.window
             AND paid.kind = 'override' AND paid.allowance = override_pool.override_id AND paid.interval < ?4
         ), 0)
         WHERE provider = ?1 AND account = ?2 AND window = ?3 AND settled_used IS NULL
           AND EXISTS (SELECT 1 FROM override WHERE override.id = override_pool.override_id AND override.at < ?4)`,
        provider, account, window, end!,
      );
      // What allowances paid stays, because it is never counted in the seven days that a budget has used.
      this.#run("DELETE FROM counted WHERE provider = ? AND account = ? AND window = ? AND interval < ?", provider, account, window, end!);
      this.#run("UPDATE usage_limit SET beginning = ?, learned = ? WHERE provider = ? AND account = ? AND window = ?", next === null ? null : JSON.stringify(next), learned === null ? null : JSON.stringify(learned), provider, account, window);
    });
  }

  // What is written down for each interval of an open period of a weekly pool.

  /** The intervals that were counted, in their order. */
  counted({ provider, account, window }: Pool): Counted[] {
    return this.#all("SELECT interval, period_start AS start, measured_from AS \"from\", used, loans, lent FROM counted WHERE provider = ? AND account = ? AND window = ? ORDER BY interval", provider, account, window).map((row) => ({ ...(row as unknown as Counted), lent: new Map(Object.entries(JSON.parse(row["lent"] as string) as Record<BudgetId, number>)) }));
  }

  /** What allowances paid in the periods that are not settled, in the order of the intervals. */
  paidBack({ provider, account, window }: Pool): PaidBack[] {
    return this.#all(`SELECT interval, client, session, model, budget, kind, allowance, percent FROM paid WHERE ${OPEN_IN("paid")} ORDER BY interval, rowid`, provider, account, window) as unknown as PaidBack[];
  }

  /** Keeps what was paid of one interval on a limit. `budget` is the path that 0.2 knows the budget by, and `usd` is `null` on a limit that is inside another, where the same payment stands too. */
  addPaid({ provider, account, window }: Pool, paid: readonly (PaidBack & { readonly budgetId: string; readonly usd: number | null })[]): void {
    for (const { interval, client, session, model, budget, kind, allowance, percent, budgetId, usd } of paid) {
      this.#run("INSERT INTO paid (provider, account, window, interval, client, session, model, budget, kind, allowance, percent, budget_id, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", provider, account, window, interval, client, session, model, budget, kind, allowance, percent, budgetId, usd);
    }
  }

  // Overrides.

  /** Keeps a new override with the weekly pools that it counts on, and gives it with its ID. */
  addOverride({ changeId, workspace, thread, provider, model, amount, at, by, pools, usd, expiresAt, confirmsReservations }: NewOverride): StoredOverride {
    return this.transaction(() => {
      const order = this.#nextNumber();
      const seq = (this.#get("SELECT count(*) AS count FROM override")!["count"] as number) + 1;
      const id = `override-${seq}`;
      this.#run("INSERT INTO override (number, id, change_id, workspace, thread, provider, model, amount, at, issuer, subject, name, withdrawn_at, withdrawn_number, usd, expires_at, confirms_reservations) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)", order, id, changeId, workspace, thread, provider, model, JSON.stringify(amount), at, by.issuer, by.subject, by.name, usd, expiresAt, confirmsReservations ? 1 : 0);
      for (const pool of pools) this.#run("INSERT INTO override_pool VALUES (?, ?, ?, ?, ?, ?, NULL)", id, pool.provider, pool.account, pool.window, pool.periodStart, pool.until);
      return this.override(id)!;
    });
  }

  /** Every override, in the order in which it was granted. */
  overrides(): StoredOverride[] {
    const pools = Map.groupBy(
      this.#all("SELECT override_id, provider, account, window, period_start AS periodStart, until, settled_used AS settledUsed FROM override_pool ORDER BY provider, window"),
      ({ override_id }) => override_id as string,
    );
    return this.#all("SELECT * FROM override ORDER BY number").map((row) => overrideOf(row, (pools.get(row["id"] as string) ?? []).map(({ override_id: _, ...pool }) => pool as unknown as OverridePool)));
  }

  override(id: OverrideId): StoredOverride | null {
    const row = this.#get("SELECT * FROM override WHERE id = ?", id);
    if (row === undefined) return null;
    const pools = this.#all("SELECT provider, account, window, period_start AS periodStart, until, settled_used AS settledUsed FROM override_pool WHERE override_id = ? ORDER BY provider, window", id) as unknown as OverridePool[];
    return overrideOf(row, pools);
  }

  /** Marks an override as withdrawn, if it was not yet. */
  withdrawOverride(id: OverrideId, at: Seconds): boolean {
    return this.transaction(() => {
      const order = this.#nextNumber();
      return this.#run("UPDATE override SET withdrawn_at = ?, withdrawn_number = ? WHERE id = ? AND withdrawn_at IS NULL", at, order, id) === 1;
    });
  }

  /** The budget that may borrow on each pool. */
  borrowers(): Map<PoolId, Borrower> {
    return new Map(this.#all("SELECT pool, borrower FROM borrower").map(({ pool, borrower }) => [pool as PoolId, JSON.parse(borrower as string) as Borrower]));
  }
  keepBorrower(pool: PoolId, borrower: Borrower | null): void {
    if (borrower === null) this.#run("DELETE FROM borrower WHERE pool = ?", pool);
    else this.#run("INSERT INTO borrower VALUES (?, ?) ON CONFLICT DO UPDATE SET borrower = excluded.borrower", pool, JSON.stringify(borrower));
  }


  /** The settled periods of a pool that ended after a time, whichever account that was, and whose work says what one percent takes. */
  settledEnds({ provider, window }: Pick<Limit, "provider" | "window">, since: Seconds): { readonly account: string; readonly end: Seconds }[] {
    return this.#all("SELECT account, end FROM period WHERE provider = ? AND window = ? AND end > ? AND work_per_percent IS NOT NULL ORDER BY end, account", provider, window, since) as unknown as { account: string; end: Seconds }[];
  }
  /** What was done in one settled period. */
  workIn({ provider, account, window }: Pool, end: Seconds): Pick<SettledCharge, "interval" | "workspace" | "client" | "session" | "model" | "work" | "work-type">[] {
    return this.#all('SELECT latest AS interval, workspace, client, session, model, work, work_type AS "work-type" FROM period_charge WHERE provider = ? AND account = ? AND window = ? AND end = ? ORDER BY rowid', provider, account, window, end) as unknown as SettledCharge[];
  }

  /** The charges of a period that is over, each of one interval and with what it was for. */
  chargesOf({ end, charges }: MeasuredPeriod, purposeOf: (charge: Charge) => Purpose, settledOf?: (charge: Charge) => { readonly workspace: string; readonly purpose: Purpose } | null): SettledCharge[] {
    const workspaceOf = this.workspacesBy()(end!);
    return charges.map((charge): SettledCharge => {
      const fixed = settledOf?.(charge);
      if (fixed !== null && fixed !== undefined) return { ...charge, workspace: fixed.workspace, ...fixed.purpose };
      const mapped = workspaceOf === null ? charge : { ...charge, workspace: workspaceOf(charge) };
      return { ...mapped, ...purposeOf(mapped) };
    });
  }
  /** The same added up, as they are written when it is settled. */
  settledCharges(...given: Parameters<Store["chargesOf"]>): SettledCharge[] {
    return addedUp(this.chargesOf(...given));
  }

  /** Whose what was used with a key is, as it was known at a time. What nobody had the key for then is nobody's, also when a workspace has joined with it since or its removal was undone since. Where none has, it gives `null`. */
  workspacesBy(): (time: Seconds) => ((use: Pick<Charge, "client" | "workspace" | "interval">) => string | null) | null {
    const keys = this.#all("SELECT client, workspace, since, until FROM client_key") as unknown as { client: string; workspace: string; since: Seconds; until: Seconds | null }[];
    const undone = this.#all("SELECT workspace, at, undone_at AS undoneAt FROM workspace_removal WHERE undone_at IS NOT NULL ORDER BY at, rowid") as unknown as { workspace: string; at: Seconds; undoneAt: Seconds }[];
    const latest = Math.max(keys.reduce((last, { since }) => Math.max(last, since), 0), undone.reduce((last, { undoneAt }) => Math.max(last, undoneAt), 0));
    return (time) => {
      if (latest < time) return null;
      const then = Map.groupBy(keys.filter(({ since }) => since < time), ({ client }) => client);
      const removedThen = Map.groupBy(undone.filter(({ at, undoneAt }) => at < time && undoneAt >= time), ({ workspace }) => workspace);
      return ({ client, workspace, interval }) => {
        if (workspace === null || client === null) return null;
        if (!then.get(client)?.some((key) => key.workspace === workspace && (key.until === null || key.until > interval))) return null;
        if (removedThen.get(workspace)?.some(({ at }) => interval >= at)) return null;
        return workspace;
      };
    };
  }

  /** Whose what was used with a key is, as it stood strictly before an action order number, for settling a workspace removal once. */
  workspacesBefore(beforeNumber: number): (use: Pick<Charge, "client" | "workspace" | "interval">) => string | null {
    const keys = this.#all("SELECT client, workspace, until, until_number AS untilNumber FROM client_key WHERE since_number < ?", beforeNumber) as unknown as {
      client: string; workspace: string; until: Seconds | null; untilNumber: number | null;
    }[];
    const byClient = Map.groupBy(keys, ({ client }) => client);
    const removedThen = Map.groupBy(
      this.#all("SELECT workspace, at FROM workspace_removal WHERE number < ?1 AND undone_number IS NOT NULL AND undone_number > ?1", beforeNumber) as unknown as { workspace: string; at: Seconds }[],
      ({ workspace }) => workspace,
    );
    return ({ client, workspace, interval }) => {
      if (workspace === null || client === null) return null;
      if (!byClient.get(client)?.some((key) => key.workspace === workspace && (key.untilNumber === null || key.untilNumber >= beforeNumber || key.until! > interval))) return null;
      if (removedThen.get(workspace)?.some(({ at }) => interval >= at)) return null;
      return workspace;
    };
  }

  /** Names what `removals` and `removedCharges` give now, so nobody re-reads them while unchanged. `null` inside a transaction. */
  removedNow(): string | null {
    if (this.#db.isTransaction) return null;
    const row = this.#get("SELECT count(*) AS count, coalesce(sum(settled_to), 0) AS settled, count(undone_at) AS undone, count(rejoined_at) AS rejoined, (SELECT count(*) FROM removed_charge) AS charges, (SELECT coalesce(max(interval), 0) FROM removed_charge) AS latest FROM workspace_removal")!;
    return `${row["count"]} ${row["settled"]} ${row["undone"]} ${row["rejoined"]} ${row["charges"]} ${row["latest"]}`;
  }

  /** Every recorded workspace removal, in the order in which it happened. */
  removals(): WorkspaceRemoval[] {
    return this.#all("SELECT number, change, workspace, at, settled_to AS settledTo, undone_at AS undoneAt, undone_number AS undoneNumber, rejoined_at AS rejoinedAt, rejoined_number AS rejoinedNumber FROM workspace_removal ORDER BY number") as unknown as WorkspaceRemoval[];
  }

  /** Every settled charge of a removed workspace. */
  removedCharges(): RemovedCharge[] {
    return this.#all("SELECT change, interval, client, session, workspace, thread, owner, work_type AS workType, operator, scheduled FROM removed_charge").map(({ change, interval, client, session, workspace, thread, owner, workType, operator, scheduled }) => ({
      change: change as string,
      interval: interval as Seconds,
      client: client as string,
      session: session as string,
      workspace: workspace as string,
      thread: thread as string | null,
      purpose: { owner: owner as string | null, "work-type": workType as string | null, operator: operator as string | null },
      scheduled: scheduled === 1,
    }));
  }

  /** Distinct `(interval, workspace, client, session)` entries recorded in `usage` within `[from, to)`. */
  usageEntries(from: Seconds, to: Seconds): { readonly interval: Seconds; readonly workspace: string | null; readonly client: string | null; readonly session: string | null }[] {
    return this.#all("SELECT DISTINCT start AS interval, workspace, client, session FROM usage WHERE start >= ? AND start < ? ORDER BY start", from, to) as unknown as { interval: Seconds; workspace: string | null; client: string | null; session: string | null }[];
  }

  /** Writes settled charges for a workspace removal once, and advances its settled watermark when given. */
  recordRemovedCharges(change: string, settledTo: Seconds | null, rows: readonly Omit<RemovedCharge, "change">[]): void {
    this.transaction(() => {
      for (const { interval, client, session, workspace, thread, purpose, scheduled } of rows) {
        this.#run("INSERT INTO removed_charge VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING", change, interval, client, session, workspace, thread, purpose.owner, purpose["work-type"], purpose.operator, scheduled ? 1 : 0);
      }
      if (settledTo !== null) this.#run("UPDATE workspace_removal SET settled_to = max(coalesce(settled_to, 0), ?) WHERE change = ?", settledTo, change);
    });
  }

  /** The settled periods of a pool that were measured for so long at least, the latest first. */
  periodsOf({ provider, account, window }: Pool, limit = -1, measured: Seconds = 0): SettledPeriod[] {
    return this.#all("SELECT start, end, resets_at AS resetsAt, measured_from AS \"from\", measured_to AS \"to\", used AS divided, before, outside, work_per_percent AS workPerPercent FROM period WHERE provider = ? AND account = ? AND window = ? AND measured_to - measured_from >= ? ORDER BY end DESC LIMIT ?", provider, account, window, measured, limit).map((row) => ({
      ...(row as unknown as MeasuredPeriod),
      charges: this.#all('SELECT latest AS interval, workspace, client, session, model, owner, work_type AS "work-type", operator, work, percent, paid FROM period_charge WHERE provider = ? AND account = ? AND window = ? AND end = ? ORDER BY rowid', provider, account, window, row["end"]!) as unknown as SettledCharge[],
    }));
  }

  /** The settled periods of a pool that ended last, the latest first, whichever account that was. */
  lastPeriods({ provider, window }: Pick<Limit, "provider" | "window">, limit: number): FinishedPeriod[] {
    return this.#all("SELECT provider, account, window, start, end, used, before, outside, reserve, reserve_left AS reserveLeft FROM period WHERE provider = ? AND window = ? ORDER BY end DESC LIMIT ?", provider, window, limit) as unknown as FinishedPeriod[];
  }
  /** How each budget stood when a period was settled, in the order of a page. Empty for one from before Broam 0.2.0. */
  stoodIn({ provider, account, window, end }: Pick<FinishedPeriod, "provider" | "account" | "window" | "end">): Stood[] {
    return this.#all("SELECT budget, name, product, share, used, extra, borrowed, lent, expired FROM period_budget WHERE provider = ? AND account = ? AND window = ? AND end = ? ORDER BY rowid", provider, account, window, end) as unknown as Stood[];
  }
  /** What each owner, work type or operator was charged in a settled period, and with `null` what had none, apart what was scheduled. */
  chargedIn({ provider, account, window, end }: Pick<FinishedPeriod, "provider" | "account" | "window" | "end">, by: LabelPart): ChargedIn[] {
    const column = { owner: "owner", "work-type": "work_type", operator: "operator" }[by];
    return this.#all(`SELECT ${column} AS name, coalesce(scheduled, 0) AS scheduled, sum(percent) AS percent, sum(extra) AS extra FROM period_charge WHERE provider = ? AND account = ? AND window = ? AND end = ? GROUP BY 1, 2 ORDER BY 1, 2`, provider, account, window, end).map((row) => ({ ...(row as unknown as ChargedIn), scheduled: row["scheduled"] === 1 }));
  }

  /** When the last settled week ended, of any provider and account, or `null`. */
  lastWeekEnd(): Seconds | null {
    return this.#get("SELECT max(end) AS end FROM period WHERE resets_at - start > ?", DAY)!["end"] as number | null;
  }

  /** The start of the oldest interval that is kept. */
  oldestInterval(): Seconds | null {
    return this.#get("SELECT min(start) AS start FROM interval")!["start"] as number | null;
  }

  /**
   * Gives the budget of a use by what is written down of its thread: what an operator set for it or for the closest thread above
   * it, or else what one of these declared, or else Unassigned. A budget that was merged is the one that it became a part of.
   */
  recordedBudgets(): PrunedFor {
    const read = (sql: string): Map<string, string> => new Map(this.#all(sql).map(({ workspace, thread, value }) => [`${workspace}\n${thread}`, value as string]));
    const pins = read("SELECT workspace, thread, budget_id AS value FROM thread_attribution");
    const declared = read("SELECT workspace, thread, declared_budget AS value FROM thread_meta WHERE declared_budget IS NOT NULL");
    const parents = read("SELECT workspace, id AS thread, parent AS value FROM thread WHERE parent IS NOT NULL");
    const sessions = read("SELECT workspace, session AS thread, thread AS value FROM thread_session ORDER BY since, since_number");
    const merged = new Map(this.#all("SELECT id, merged_into FROM budget WHERE merged_into IS NOT NULL").map(({ id, merged_into: into }) => [id as string, into as string]));
    return ({ workspace, session }) => {
      const above = new Set<string>();
      for (let thread = sessions.get(`${workspace}\n${session}`); thread !== undefined && !above.has(thread); thread = parents.get(`${workspace}\n${thread}`)) above.add(thread);
      const first = (of: ReadonlyMap<string, string>): string | undefined => [...above].map((thread) => of.get(`${workspace}\n${thread}`)).find((found) => found !== undefined);
      let budget = first(pins) ?? first(declared) ?? UNASSIGNED_BUDGET;
      while (merged.has(budget)) budget = merged.get(budget)!;
      return budget;
    };
  }

  /** Deletes some of the usage, and adds it to what its budgets used in all. A request without a price costs what the others of its provider do on average. */
  #deleteUsage(where: string, values: readonly SQLInputValue[], budgetOf: PrunedFor): void {
    const spent = new Map<string, number>();
    const rows = this.#all(
      `SELECT start AS interval, workspace, session, usage.provider, model, sum(price + unpriced_tokens * coalesce(average, 0)) AS usd
       FROM usage LEFT JOIN (SELECT provider AS of, sum(price) / nullif(sum(tokens - unpriced_tokens), 0) AS average FROM usage GROUP BY provider) ON of = usage.provider
       WHERE ${where} GROUP BY 1, 2, 3, 4, 5`,
      ...values,
    );
    for (const row of rows) {
      const budget = budgetOf(row as unknown as PrunedUse);
      spent.set(budget, (spent.get(budget) ?? 0) + (row["usd"] as number));
    }
    for (const [budget, usd] of spent) this.#run("INSERT INTO budget_lifetime_spend VALUES (?, ?) ON CONFLICT DO UPDATE SET pre_retention_usd = pre_retention_usd + excluded.pre_retention_usd", budget, usd);
    this.#run(`DELETE FROM usage WHERE ${where}`, ...values);
  }

  /** What each budget used in intervals that are deleted, in US dollars, by its ID. */
  lifetimeSpend(): ReadonlyMap<string, number> {
    return new Map(this.#all("SELECT budget_id, pre_retention_usd FROM budget_lifetime_spend").map(({ budget_id: id, pre_retention_usd: usd }) => [id as string, usd as number]));
  }

  /**
   * Deletes intervals and readings from before a time that no open period needs. A limit that was not read since then is gone.
   * What is deleted stays in what its budgets used in all, by \`budgetOf\`. The calendar weeks that lose an interval are worked
   * out for the last time by \`snapshot\`, which gets the start of the first week that stays, and then frozen.
   */
  deleteBefore(until: Seconds, { budgetOf = this.recordedBudgets(), snapshot }: { readonly budgetOf?: PrunedFor; readonly snapshot?: (before: Seconds) => void } = {}): void {
    this.transaction(() => {
      const needed = new Map<string, Seconds>();
      for (const limit of this.#windows()) {
        const { provider, account, window } = limit;
        const readings = this.#get("SELECT max(at) AS latest, min(at) AS first FROM reading WHERE provider = ? AND account = ? AND window = ?", provider, account, window)!;
        const isGone = ((readings["latest"] as number | null) ?? 0) < until;
        // A pool with no settled period yet needs everything since its first reading.
        const since = Math.min(until, this.settledUntil(limit).beginning?.at ?? (readings["first"] as number | null) ?? until);
        this.#run("DELETE FROM reading WHERE provider = ? AND account = ? AND window = ? AND at < ?", provider, account, window, isGone ? until : since);
        if (isGone) {
          for (const table of ["usage_limit", "counted", "paid"]) this.#run(`DELETE FROM ${table} WHERE provider = ? AND account = ? AND window = ?`, provider, account, window);
          this.#run("DELETE FROM state WHERE name = ?", firstReadingOf(limit));
        } else needed.set(provider, Math.min(needed.get(provider) ?? until, since));
      }
      const whole = weekFrom(until);
      snapshot?.(whole);
      this.#freezeWeeks(whole);
      for (const { provider } of this.#all("SELECT DISTINCT provider FROM usage")) this.#deleteUsage("usage.provider = ? AND start < ?", [provider!, needed.get(provider as string) ?? until], budgetOf);
      this.#run("DELETE FROM paid WHERE interval < ?", Math.min(until, ...needed.values()));
      this.#run("DELETE FROM removed_charge WHERE interval < ?", Math.min(until, ...needed.values()));
      this.#run("DELETE FROM reported_reading WHERE known < ?", until);
      this.#run("DELETE FROM recorded WHERE EXISTS (SELECT 1 FROM recorded AS next WHERE next.name = recorded.name AND next.number > recorded.number AND next.at < ?)", until);
      this.#run("DELETE FROM interval WHERE start < ?", until);
      this.#run("DELETE FROM combined_interval WHERE start < ?", until);
      this.#run("DELETE FROM measured_session WHERE latest < ?", until);
      this.#run("DELETE FROM measured_model WHERE hour < ?", until);
      this.#run("DELETE FROM thread_move WHERE at < ?", until);
      this.#run("DELETE FROM thread_need WHERE at < ?", until);
    });
  }

  /** Has nothing change the calendar weeks any more that began before a time. */
  #freezeWeeks(before: Seconds): void {
    for (const table of ["weekly_snapshot", "weekly_breakdown"]) this.#run(`UPDATE ${table} SET frozen = 1 WHERE week_start < ? AND frozen = 0`, before);
  }

  /** Is another number once another connection has written something, for one that only reads. What it read before holds as long as the number stays the same. */
  get othersWrote(): number {
    return this.#db.othersWrote;
  }

  // How far Xolotl's intervals were read, and since when it has been silent.

  state(name: `first-reading ${string}` | `${typeof REFILLS} ${string}` | "started-at" | "antigravity-started" | "intervals-from" | "intervals-to" | "xolotl-silent-since" | "filled-in" | "old-limits-since"): Seconds | null {
    return (this.#get("SELECT value FROM state WHERE name = ?", name)?.["value"] as number | undefined) ?? null;
  }

  setState(name: Parameters<Store["state"]>[0], value: Seconds | null): void {
    this.#run("INSERT INTO state VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value", name, value);
  }

  // The workspaces, and their projects and threads.

  workspaces(): Workspace[] {
    const clients = Map.groupBy(this.#all("SELECT client, workspace FROM client_key WHERE until IS NULL ORDER BY client"), ({ workspace }) => workspace as string);
    const settings = this.settings();
    return this.#all("SELECT id, name, address, joined_at AS joinedAt FROM workspace JOIN joining ON number = (SELECT min(number) FROM joining WHERE workspace = workspace.id) WHERE workspace.removed_at IS NULL ORDER BY name, id").map((row) => ({
      ...(row as unknown as Workspace),
      held: (settings.get(WORKSPACE_HELD(row["id"] as string)) as boolean | undefined) ?? true,
      clients: (clients.get(row["id"] as string) ?? []).map(({ client }) => client as string),
    }));
  }

  /** Whether a workspace is currently joined. */
  isJoined(workspace: string): boolean {
    return this.#get("SELECT 1 FROM workspace WHERE id = ? AND removed_at IS NULL", workspace) !== undefined;
  }

  /** The workspaces that are joined, or removed recently enough that they can still be put back. */
  keptWorkspaces(): Set<string> {
    return new Set(this.#all("SELECT id FROM workspace WHERE removed_at IS NULL OR EXISTS (SELECT 1 FROM joining WHERE joining.workspace = workspace.id)").map(({ id }) => id as string));
  }

  /** The workspace that has one of these client keys, or that has asked for it and not used its new token yet, when it is another than this one. */
  ownerOf(clients: readonly string[], workspace: string): { readonly client: string; readonly name: string } | null {
    for (const client of clients) {
      const owner = this.#get(
        `SELECT joining.name FROM joining JOIN workspace ON workspace.id = joining.workspace
         WHERE workspace.removed_at IS NULL AND joining.workspace <> ?1
           AND (EXISTS (SELECT 1 FROM json_each(joining.clients) WHERE value = ?2) OR joining.workspace = (SELECT workspace FROM client_key WHERE client = ?2 AND until IS NULL))
         ORDER BY joining.number LIMIT 1`,
        workspace, client,
      );
      if (owner !== undefined) return { client, name: owner["name"] as string };
    }
    return null;
  }

  /** Has a workspace join. What a first one brings, or one that joins again after being removed, is in effect at once. One that is joined already keeps everything as it is until its new token is first used. */
  join({ workspace, name, address, clients, token, session }: Joining, now: Seconds): void {
    this.transaction(() => {
      const before = this.#get("SELECT removed_at FROM workspace WHERE id = ?", workspace);
      const isFirst = before === undefined || before["removed_at"] !== null;
      if (before === undefined) {
        this.#run("INSERT INTO workspace VALUES (?, ?, NULL, NULL)", workspace, now);
      } else if (before["removed_at"] !== null) {
        const order = this.#nextNumber();
        this.#run("UPDATE workspace SET joined_at = ?, removed_at = NULL, silent_since = NULL WHERE id = ?", now, workspace);
        this.#run("UPDATE workspace_removal SET rejoined_at = ?, rejoined_number = ? WHERE workspace = ? AND undone_at IS NULL AND rejoined_at IS NULL", now, order, workspace);
        this.#run("UPDATE thread_move SET ended_at = ? WHERE workspace = ? AND ended_at IS NULL", now, workspace);
        this.#run("DELETE FROM thread_model WHERE workspace = ?", workspace);
        this.#run("DELETE FROM joining WHERE workspace = ?", workspace);
        this.#run("DELETE FROM setting WHERE name IN (?, ?)", WORKSPACE_REMOVED(workspace), WORKSPACE_HELD(workspace));
      }
      this.#run("INSERT INTO joining (workspace, token, name, address, session, clients) VALUES (?, ?, ?, ?, ?, ?)", workspace, token, name, address, session, JSON.stringify(clients));
      if (isFirst) {
        this.#giveKeys(workspace, clients, now);
        this.bumpDivisionRevision();
      }
    });
  }

  /** From now on a workspace has these keys and no others. What it used with one that it gives up stays its own. What was used with one while no workspace had it becomes this one's, but for the periods that are settled. */
  #giveKeys(workspace: string, clients: readonly string[], now: Seconds): void {
    const order = this.#nextNumber();
    this.#run("UPDATE client_key SET until = ?, until_number = ? WHERE workspace = ? AND until IS NULL AND client NOT IN (SELECT value FROM json_each(?))", now, order, workspace, JSON.stringify(clients));
    for (const client of clients) {
      if (this.#run("INSERT INTO client_key VALUES (?, ?, ?, ?, NULL, NULL) ON CONFLICT DO NOTHING", client, workspace, now, order) === 0) continue;
      const filled = this.#run("UPDATE usage SET workspace = ? WHERE client = ? AND workspace IS NULL", workspace, client);
      this.#run("UPDATE OR REPLACE measured_session SET workspace = ? WHERE client = ? AND workspace = ''", workspace, client);
      if (filled > 0) this.#noteFilled();
    }
    this.#fillAccounts(workspace);
  }

  /** The workspace that a token belongs to, and whether the token is one that was not used yet and takes the place of another. */
  isKnown(token: string): { readonly id: string; readonly isNew: boolean } | null {
    const found = this.#get(
      `SELECT joining.workspace, EXISTS (SELECT 1 FROM joining AS older WHERE older.workspace = joining.workspace AND older.number < joining.number) AS isNew
       FROM joining JOIN workspace ON workspace.id = joining.workspace
       WHERE workspace.removed_at IS NULL AND joining.token = ?`,
      token,
    );
    return found === undefined ? null : { id: found["workspace"] as string, isNew: found["isNew"] === 1 };
  }

  /** The workspace that a token belongs to, and whether this is the first use of it that put what came with it in the place of what was. */
  workspaceOf(token: string, now: Seconds): { readonly id: string; readonly isNew: boolean } | null {
    return this.transaction(() => {
      const found = this.#get("SELECT joining.workspace, joining.number, joining.clients FROM joining JOIN workspace ON workspace.id = joining.workspace WHERE workspace.removed_at IS NULL AND joining.token = ?", token);
      if (found === undefined) return null;
      const id = found["workspace"] as string;
      const isNew = this.#run("DELETE FROM joining WHERE workspace = ? AND number < ?", id, found["number"]!) > 0;
      if (isNew) {
        this.#giveKeys(id, JSON.parse(found["clients"] as string) as string[], now);
        this.bumpDivisionRevision();
      }
      return { id, isNew };
    });
  }

  /** The T3 Code session of a workspace that is in effect: which it is, and as its client wrote it. */
  sessionOf(workspace: string): { readonly number: number; readonly session: string } | null {
    return (this.#get("SELECT joining.number, joining.session FROM joining JOIN workspace ON workspace.id = joining.workspace WHERE workspace.removed_at IS NULL AND joining.workspace = ? ORDER BY joining.number LIMIT 1", workspace) as unknown as { number: number; session: string } | undefined) ?? null;
  }

  /** One session by its number, or `null` when another is in its place or its workspace was removed. */
  session(number: number): string | null {
    return (this.#get("SELECT joining.session FROM joining JOIN workspace ON workspace.id = joining.workspace WHERE workspace.removed_at IS NULL AND joining.number = ?", number)?.["session"] as string | undefined) ?? null;
  }

  /** Puts a renewed session in the place of the one it was made from, and says whether that was still there. Also while its workspace is undoably removed, because T3 Code has already rotated it and an undo needs the new one. */
  renewSession(number: number, previous: string, renewed: string): boolean {
    return this.#run("UPDATE joining SET session = ? WHERE number = ? AND session = ?", renewed, number, previous) === 1;
  }

  saveProjects(projects: readonly Project[]): void {
    this.transaction(() => {
      for (const { workspace, id, name, repo = null } of projects) if (this.isJoined(workspace)) this.#run("INSERT INTO project VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET name = excluded.name, repo = coalesce(excluded.repo, repo)", workspace, id, name, repo);
    });
  }

  projects(): Project[] {
    return this.#all("SELECT project.workspace, project.id, project.name, project.repo FROM project JOIN workspace ON workspace.id = project.workspace WHERE workspace.removed_at IS NULL ORDER BY project.name, project.id") as unknown as Project[];
  }

  /** Keeps threads, and says whether one is new or can be for something else now. They stay when T3 Code deletes them, because what they used stays charged to them. */
  saveThreads(threads: readonly Thread[], drivers: Readonly<Record<string, KnownProvider>> = {}): boolean {
    return this.transaction(() => {
      let isMoved = false;
      for (const { workspace, id, project, title, parent, group, latestRun, latestRunAt, model } of threads) {
        if (!this.isJoined(workspace)) continue;
        isMoved ||= this.#get("SELECT 1 FROM thread WHERE workspace = ? AND id = ? AND project = ? AND parent IS ? AND thread_group IS ?", workspace, id, project, parent, group?.id ?? null) === undefined;
        if (group !== null) this.#run("INSERT INTO thread_group VALUES (?, ?) ON CONFLICT DO UPDATE SET name = excluded.name", group.id, group.name);
        this.#run(
          `INSERT INTO thread VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
           ON CONFLICT DO UPDATE SET project = excluded.project, title = excluded.title, parent = excluded.parent, thread_group = excluded.thread_group, latest_run = excluded.latest_run, latest_run_at = excluded.latest_run_at, provider_instance = coalesce(excluded.provider_instance, provider_instance), model = coalesce(excluded.model, model)`,
          workspace, id, project, title, parent, group?.id ?? null, latestRun, latestRunAt, model?.instance ?? null, model?.model ?? null,
        );
        if (model != null) {
          const provider = drivers[model.instance] ?? DRIVERS[model.instance]?.provider;
          if (provider !== undefined) {
            this.#run(
              "INSERT INTO thread_model VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET provider_instance = excluded.provider_instance, model = excluded.model",
              workspace, id, provider, model.instance, model.model,
            );
          }
        }
      }
      return isMoved;
    });
  }

  /** The last model a thread had on each provider. */
  threadModels(workspace: string, thread: string): Map<KnownProvider, { readonly instance: string; readonly model: string }> {
    return new Map(
      this.#all("SELECT provider, provider_instance, model FROM thread_model WHERE workspace = ? AND thread = ?", workspace, thread).map((row) => [
        row["provider"] as KnownProvider,
        { instance: row["provider_instance"] as string, model: row["model"] as string },
      ]),
    );
  }

  /** Records one active move for `(workspace, thread, heldRun)` with a shared action order number. When `endedMove` is given, any older unrun move at or below that number is ended first so a press after reopening is not blocked by a slow earlier cancellation. Returns `null` when the workspace is not joined or an active move already exists for that held run (except idempotent automatic retries). */
  addMove(move: Omit<StoredMove, "number" | "ranAt" | "endedAt">, endedMove?: number): StoredMove | null {
    return this.transaction(() => {
      if (!this.isJoined(move.workspace)) return null;
      if (endedMove !== undefined) {
        this.#run("UPDATE thread_move SET ended_at = ? WHERE workspace = ? AND thread = ? AND held_run = ? AND ended_at IS NULL AND ran_at IS NULL AND number <= ?", move.at, move.workspace, move.thread, move.heldRun, endedMove);
      }
      const existing = this.#get("SELECT * FROM thread_move WHERE workspace = ? AND thread = ? AND held_run = ? AND ended_at IS NULL", move.workspace, move.thread, move.heldRun);
      if (existing !== undefined) {
        const found = moveOf(existing);
        return move.kind === "auto" && found.kind === "auto" ? found : null;
      }
      const number = this.#nextNumber();
      this.#run(
        "INSERT INTO thread_move (number, workspace, thread, kind, change_id, held_run, from_provider, from_account, from_window, from_period_start, from_until, to_provider, to_account, to_window, to_instance, to_model, at, text, issuer, subject, name, ran_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)",
        number, move.workspace, move.thread, move.kind, move.changeId, move.heldRun,
        move.from.provider, move.from.account, move.from.window, move.from.periodStart, move.from.until,
        move.to.provider, move.to.account, move.to.window, move.to.instance, move.to.model,
        move.at, move.text, move.by?.issuer ?? null, move.by?.subject ?? null, move.by?.name ?? null,
      );
      return { ...move, number, ranAt: null, endedAt: null };
    });
  }

  /** The active (non-ended) move for a thread's held run, or `null`. */
  activeMove(workspace: string, thread: string, heldRun: string): StoredMove | null {
    const row = this.#get("SELECT * FROM thread_move WHERE workspace = ? AND thread = ? AND held_run = ? AND ended_at IS NULL", workspace, thread, heldRun);
    return row === undefined ? null : moveOf(row);
  }

  /** Marks a move as confirmed to have run, once Broam observes evidence of its run. */
  markMoveRan(number: number, ranAt: Seconds): boolean {
    return this.#run("UPDATE thread_move SET ran_at = ? WHERE number = ? AND ran_at IS NULL", ranAt, number) > 0;
  }

  /** Ends one move that has not run. */
  endMove(number: number, endedAt: Seconds): boolean {
    return this.#run("UPDATE thread_move SET ended_at = ? WHERE number = ? AND ended_at IS NULL AND ran_at IS NULL", endedAt, number) > 0;
  }

  /** Ends unrun moves of a thread, optionally bounded to `number <= upTo` so a late write never ends a newer press. */
  endMovesOf(workspace: string, thread: string, endedAt: Seconds, upTo?: number): number {
    return upTo === undefined
      ? this.#run("UPDATE thread_move SET ended_at = ? WHERE workspace = ? AND thread = ? AND ended_at IS NULL AND ran_at IS NULL", endedAt, workspace, thread)
      : this.#run("UPDATE thread_move SET ended_at = ? WHERE workspace = ? AND thread = ? AND ended_at IS NULL AND ran_at IS NULL AND number <= ?", endedAt, workspace, thread, upTo);
  }

  /** The latest automatic move of a thread that was observed to have run, ordered by its number, or `null`. */
  latestAutoMove(workspace: string, thread: string): StoredMove | null {
    const row = this.#get("SELECT * FROM thread_move WHERE workspace = ? AND thread = ? AND kind = 'auto' AND ran_at IS NOT NULL ORDER BY number DESC LIMIT 1", workspace, thread);
    return row === undefined ? null : moveOf(row);
  }

  /** Every recorded move of a thread, newest first by number. */
  movesOf(workspace: string, thread: string): StoredMove[] {
    return this.#all("SELECT * FROM thread_move WHERE workspace = ? AND thread = ? ORDER BY number DESC", workspace, thread).map(moveOf);
  }

  /**
   * Records one `need.ask` press for `(workspace, thread)` with a shared action order number. Returns `null` when the
   * workspace is not joined or a press newer than `goneUpTo` (and not invalidated by a subsequent workspace removal)
   * already stands for the thread.
   */
  addNeed(need: Omit<StoredNeed, "number" | "askRun" | "askBeganAt" | "answeredAt" | "answer">, goneUpTo = 0): StoredNeed | null {
    return this.transaction(() => {
      if (!this.isJoined(need.workspace)) return null;
      const latest = this.latestNeed(need.workspace, need.thread);
      if (latest !== null && latest.number > goneUpTo && !this.removals().some((rem) => rem.workspace === need.workspace && rem.number > latest.number)) {
        return null;
      }
      const number = this.#nextNumber();
      this.#run(
        "INSERT INTO thread_need (number, workspace, thread, change_id, held_run, message_id, provider, instance, model, at, issuer, subject, name, ask_run, ask_began_at, answered_at, answer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)",
        number, need.workspace, need.thread, need.changeId, need.heldRun, need.messageId,
        need.provider, need.instance, need.model, need.at, need.by.issuer, need.by.subject, need.by.name,
      );
      return { ...need, number, askRun: null, askBeganAt: null, answeredAt: null, answer: null };
    });
  }

  /** The latest `need.ask` press recorded for a thread, or `null`. */
  latestNeed(workspace: string, thread: string): StoredNeed | null {
    const row = this.#get("SELECT * FROM thread_need WHERE workspace = ? AND thread = ? ORDER BY number DESC LIMIT 1", workspace, thread);
    return row === undefined ? null : needOf(row);
  }

  /** Every `need.ask` press recorded for a thread, ordered by number ascending. */
  needsOf(workspace: string, thread: string): StoredNeed[] {
    return this.#all("SELECT * FROM thread_need WHERE workspace = ? AND thread = ? ORDER BY number ASC", workspace, thread).map(needOf);
  }

  /** Every recorded need question, ordered by number (for interval reserve accounting and workspace retirement). */
  needs(): StoredNeed[] {
    return this.#all("SELECT * FROM thread_need ORDER BY number").map(needOf);
  }

  /** Records the run ID and begin time of a question turn for history/reserve accounting only. */
  markNeedRun(number: number, askRun: string, askBeganAt: Seconds): boolean {
    return this.#run("UPDATE thread_need SET ask_run = ?, ask_began_at = ? WHERE number = ? AND ask_run IS NULL", askRun, askBeganAt, number) > 0;
  }

  /** Records the parsed bounded answer read from T3 Code once the question turn ends, for display/paying history only. */
  recordNeedAnswer(number: number, askRun: string, askBeganAt: Seconds, answeredAt: Seconds, answer: ParsedNeed): boolean {
    return this.#run(
      "UPDATE thread_need SET ask_run = coalesce(ask_run, ?), ask_began_at = coalesce(ask_began_at, ?), answered_at = ?, answer = ? WHERE number = ? AND answered_at IS NULL",
      askRun, askBeganAt, answeredAt, JSON.stringify(answer), number,
    ) > 0;
  }

  /** The intervals in which a thread's conversations used something, the latest first, as far back as intervals are kept. A conversation belongs to the thread that it is known to have last. */
  usedIn(workspace: string, thread: string): Seconds[] {
    return this.#all(
      `SELECT DISTINCT start FROM usage WHERE tokens > 0 AND (workspace = ?1 OR workspace IS NULL) AND session IN (
         SELECT session FROM thread_session AS own WHERE workspace = ?1 AND thread = ?2
         AND NOT EXISTS (SELECT 1 FROM thread_session AS later WHERE later.workspace = own.workspace AND later.session = own.session AND (later.since, later.since_number) > (own.since, own.since_number))
       ) ORDER BY start DESC`,
      workspace, thread,
    ).map(({ start }) => start as Seconds);
  }

  /** How many child threads were started by `parent` in `workspace`. */
  childCount(workspace: string, parent: string): number {
    return (this.#get("SELECT count(*) AS count FROM thread WHERE workspace = ? AND parent = ?", workspace, parent)?.["count"] as number | undefined) ?? 0;
  }

  /** Historical `(work, requests)` samples for a thread on one provider/account (used if the thread's earlier requests fell in a prior settled week). */
  threadRequests(workspace: string, thread: string, provider: KnownProvider, account: string): RequestSample[] {
    return this.#all(
      `SELECT usage.price AS work, usage.requests AS requests
       FROM usage JOIN thread_session ON thread_session.workspace = usage.workspace AND thread_session.session = usage.session
       WHERE usage.workspace = ? AND thread_session.thread = ? AND usage.provider = ? AND usage.account = ? AND usage.requests > 0 AND usage.price > 0`,
      workspace, thread, provider, account,
    ) as unknown as RequestSample[];
  }

  /** Every thread, with the ID of its group. */
  threads(): KnownThread[] {
    return this.#all('SELECT workspace, id, project, title, parent, thread_group AS "group", provider_instance, model FROM thread').map(knownThreadOf);
  }

  thread(workspace: string, id: string): KnownThread | undefined {
    const row = this.#get('SELECT workspace, id, project, title, parent, thread_group AS "group", provider_instance, model FROM thread WHERE workspace = ? AND id = ?', workspace, id);
    return row === undefined ? undefined : knownThreadOf(row);
  }

  /** The groups that threads of joined workspaces are in. */
  threadGroups(): { readonly id: string; readonly name: string }[] {
    return this.#all("SELECT DISTINCT thread_group.id, name FROM thread_group JOIN thread ON thread_group = thread_group.id JOIN workspace ON workspace.id = thread.workspace WHERE workspace.removed_at IS NULL ORDER BY name, thread_group.id") as unknown as { id: string; name: string }[];
  }

  /** The threads that ran since a time and whose conversations were not read since, the latest first. */
  threadsToRead(workspace: string, since: Seconds): { readonly id: string; readonly run: string }[] {
    return this.#all("SELECT id, latest_run AS run FROM thread WHERE workspace = ? AND latest_run_at >= ? AND latest_run IS NOT sessions_read_for ORDER BY latest_run_at DESC", workspace, since) as unknown as { id: string; run: string }[];
  }

  /** The threads that ran since a time, were started by no other, and of which nobody has looked what began them, the latest first. */
  threadsToTrace(workspace: string, since: Seconds, limit: number): string[] {
    return this.#all("SELECT id FROM thread WHERE workspace = ? AND latest_run_at >= ? AND parent IS NULL AND scheduled IS NULL ORDER BY latest_run_at DESC LIMIT ?", workspace, since, limit).map(({ id }) => id as string);
  }
  /** Keeps whether a workflow's start or a scheduled task of T3 Code began a thread, once, because what says so can be gone later. */
  saveScheduled(workspace: string, thread: string, isScheduled: boolean): void {
    this.#run("UPDATE thread SET scheduled = ? WHERE workspace = ? AND id = ? AND scheduled IS NULL", isScheduled ? 1 : 0, workspace, thread);
  }
  /** The threads that one of them began, each as `JSON.stringify([workspace, thread])`. */
  scheduledThreads(): ReadonlySet<string> {
    return new Set(this.#all("SELECT workspace, id FROM thread WHERE scheduled = 1").map(({ workspace, id }) => JSON.stringify([workspace, id])));
  }

  /** Since when the T3 Code server of each workspace has not answered, of those that do not. */
  silentSince(): ReadonlyMap<string, Seconds> {
    return new Map(this.#all("SELECT id, silent_since AS since FROM workspace WHERE silent_since IS NOT NULL").map(({ id, since }) => [id as string, since as Seconds]));
  }
  setSilent(workspace: string, since: Seconds | null): void {
    this.#run("UPDATE workspace SET silent_since = ? WHERE id = ?", since, workspace);
  }

  /** Keeps the sessions of a thread's conversations, beside those it had before, and since when that is known. A session that a thread shares with its child is the thread's. */
  saveSessions(workspace: string, thread: string, run: string, sessions: readonly string[], since: Seconds): void {
    this.transaction(() => {
      if (!this.isJoined(workspace) || this.thread(workspace, thread) === undefined) return;
      for (const session of sessions) {
        const order = this.#nextNumber();
        this.#run(
          `INSERT INTO thread_session SELECT ?1, ?2, ?3, ?4, ?5 WHERE coalesce((SELECT parent FROM thread WHERE workspace = ?1 AND id = ?6) = ?3, ?6 IS NULL) ON CONFLICT DO NOTHING`,
          workspace, session, thread, since, order, this.threadOf(workspace, session),
        );
      }
      this.#run("UPDATE thread SET sessions_read_for = ? WHERE workspace = ? AND id = ?", run, workspace, thread);
    });
  }

  /** Keeps whose a conversation is, as its hook says, unless that is known. A thread that Broam has not seen has none yet. */
  saveSession(workspace: string, session: string, thread: string, since: Seconds): void {
    this.transaction(() => {
      if (!this.isJoined(workspace)) return;
      if (this.threadOf(workspace, session) === null) this.#run("INSERT INTO thread_session SELECT workspace, ?, id, ?, ? FROM thread WHERE workspace = ? AND id = ?", session, since, this.#nextNumber(), workspace, thread);
    });
  }

  /** The thread that is known to have a conversation. */
  threadOf(workspace: string, session: string): string | null {
    return (this.#get("SELECT thread FROM thread_session WHERE workspace = ? AND session = ? ORDER BY since DESC, since_number DESC LIMIT 1", workspace, session)?.["thread"] as string | undefined) ?? null;
  }

  /** Whether a workspace had a conversation since a time that none of its threads is known to have. */
  hasUnknownSession(workspace: string, since: Seconds): boolean {
    return (
      this.#get(
        `SELECT 1 FROM measured_session WHERE workspace = ?1 AND latest >= ?2 AND NOT EXISTS (SELECT 1 FROM thread_session WHERE thread_session.workspace = ?1 AND thread_session.session = measured_session.session) LIMIT 1`,
        workspace, since,
      ) !== undefined
    );
  }

  /** Whose every conversation is, in the order in which that became known. A later one takes the place of an earlier one. */
  threadSessions(): KnownSession[] {
    return this.#all("SELECT workspace, session, thread, since, since_number AS sinceNumber FROM thread_session ORDER BY since, since_number") as unknown as KnownSession[];
  }

  // What people changed.

  /** Does something, gives what came of it, and leaves everything as it was. */
  tried<Result>(work: () => Result): Result {
    return this.#db.tried(work);
  }

  change(id: string): Change | null {
    const row = this.#get("SELECT * FROM change WHERE id = ?", id);
    if (row === undefined) return null;
    const { action, at, issuer, subject, name, sets_limit: setsLimit, revises, answer, replaced, kept_until: keptUntil, undone_by: undoneBy } = row;
    return { id, action, at, by: issuer === null ? null : { issuer, subject, name }, keptUntil, setsLimit: setsLimit === 1, revises: revises === 1, answer: JSON.parse(answer as string), replaced: replaced === null ? null : JSON.parse(replaced as string), undoneBy } as Change;
  }

  addChange({ id, action, at, by, setsLimit, revises = false, answer, replaced, keptUntil = at + UNDOABLE }: Omit<Change, "undoneBy" | "revises" | "keptUntil"> & Partial<Pick<Change, "revises" | "keptUntil">>): void {
    this.#run("INSERT INTO change VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)", id, action, at, by?.issuer ?? null, by?.subject ?? null, by?.name ?? null, setsLimit ? 1 : 0, revises ? 1 : 0, JSON.stringify(answer), replaced === null ? null : JSON.stringify(replaced), keptUntil);
  }

  // The ends of epics.

  addFinish({ change, epic, name, returned, report }: Finish): void {
    this.#run("INSERT INTO finish VALUES (?, ?, ?, ?, 0, ?, ?, ?)", change, epic, name, returned === null ? null : JSON.stringify(returned), report?.workspace ?? null, report?.thread ?? null, report?.id ?? null);
  }

  #finishes(where: string, ...values: SQLInputValue[]): StoredFinish[] {
    return this.#all(`SELECT finish.*, own.at, own.issuer, own.subject, own.name AS person, own.kept_until, undone.at AS undone_at FROM finish JOIN change AS own ON own.id = finish.change LEFT JOIN change AS undone ON undone.id = own.undone_by ${where}`, ...values).map(finishOf);
  }
  /** The end of an epic that a change was, or `null` for one that was none. */
  finish(change: string): StoredFinish | null {
    return this.#finishes("WHERE finish.change = ?", change)[0] ?? null;
  }
  /** The end of an epic that a workspace reported with an ID, or `null`. */
  finishBy(workspace: string, report: string): StoredFinish | null {
    return this.#finishes("WHERE finish.workspace = ? AND finish.report = ?", workspace, report)[0] ?? null;
  }
  /** The ends of the epics that are finished now, the newest first. */
  finished(): StoredFinish[] {
    return this.#finishes("JOIN setting ON setting.name = ? || finish.epic AND setting.value = '\"finished\"' AND setting.change = finish.change ORDER BY finish.rowid DESC", END(""));
  }

  /** What stands under an epic's end now, or `null` for one that goes on as if it had never ended. */
  endOf(epic: Owner): "finished" | "kept-open" | null {
    return (this.#setting(END(epic))?.value as "finished" | "kept-open" | null | undefined) ?? null;
  }

  /** Takes an epic's end off the page. */
  dismissFinish(change: string): void {
    this.#run("UPDATE finish SET is_dismissed = 1 WHERE change = ?", change);
  }

  /** Replaces the stored answer of a change just committed in the same transaction, once post-change views have been built. */
  setChangeAnswer(id: string, answer: Readonly<Record<string, unknown>>): void {
    this.#run("UPDATE change SET answer = ? WHERE id = ?", JSON.stringify(answer), id);
  }

  /** When each budget was taken away or its epic finished, also where that was put back. */
  budgetEnds(): Seconds[] {
    return this.#all("SELECT at FROM change WHERE action IN ('budget.remove', 'epic.finish') ORDER BY at").map(({ at }) => at as Seconds);
  }

  /** When the first change was made that set a limit and still stands, or `null`. */
  firstLimit(): Seconds | null {
    return this.#get(`
      SELECT min(at) AS at FROM (
        SELECT at FROM change WHERE undone_by IS NULL AND sets_limit = 1
        UNION ALL
        SELECT created_at AS at FROM budget WHERE kind != 'system'
        UNION ALL
        SELECT created_at AS at FROM time_reservation
        UNION ALL
        SELECT decided_at AS at FROM change_set WHERE status = 'applied' AND decided_at IS NOT NULL AND operations_json LIKE '%"reserve.set"%'
      )
    `)!["at"] as number | null;
  }

  /** Everything that is set, by its name, in the order in which it was first set. */
  settings(): Map<string, unknown> {
    return new Map(this.#all("SELECT name, value FROM setting WHERE value IS NOT NULL ORDER BY rowid").map(({ name, value }) => [name as string, JSON.parse(value as string) as unknown]));
  }

  #setting(name: string): Replaced["before"] {
    const row = this.#get("SELECT value, change FROM setting WHERE name = ?", name);
    return row === undefined ? null : { value: JSON.parse((row["value"] as string | null) ?? "null") as unknown, change: row["change"] as string };
  }

  #set(name: string, value: unknown, change: string, at: Seconds): void {
    // Ready work that is marked, or put back, comes after everything that was there before, also after the order.
    if (name.startsWith("ready")) {
      this.#run("DELETE FROM setting WHERE name = ?", name);
      this.#run("INSERT INTO state VALUES ('ready-revision', 1) ON CONFLICT DO UPDATE SET value = value + 1");
    }
    this.#run("INSERT INTO setting VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value, change = excluded.change", name, value === null ? null : JSON.stringify(value), change);
    this.#recordSetting(name, value, at);
  }

  /** Keeps the history of promotions, expected resets and estimates. */
  #recordSetting(name: string, value: unknown, at: Seconds): void {
    if ([PROMOTION(""), EXPECTED_RESET(""), ESTIMATE("")].some((kind) => name.startsWith(kind))) this.#run("INSERT INTO recorded (name, value, at) VALUES (?, ?, ?)", name, value === null ? null : JSON.stringify(value), at);
  }
  #recorded<Value>(kind: string): (Value & Since & { readonly of: string })[] {
    return this.#all("SELECT * FROM (SELECT number, name, value, at, lead(at) OVER (PARTITION BY name ORDER BY number) AS goneAt FROM recorded WHERE substr(name, 1, ?1) = ?2) WHERE value IS NOT NULL ORDER BY number", kind.length, kind).map(({ name, value, at, goneAt }) => ({ ...(JSON.parse(value as string) as Value), of: (name as string).slice(kind.length), at: at as Seconds, goneAt: goneAt as Seconds | null }));
  }

  /** What people entered, including edits and undo, as it stood at each interval end. */
  recordedResets(): (Announcement & Since & { readonly of: PoolId })[] {
    return this.#recorded<Announcement>(EXPECTED_RESET(""));
  }

  /** A reading changes what is shown. Its processing time is never a change to the history of what people entered. */
  resolveExpectedReset(pool: PoolId, entry: Announcement | null): void {
    this.#run("UPDATE setting SET value = ?, change = 'reading' WHERE name = ?", entry === null ? null : JSON.stringify(entry), EXPECTED_RESET(pool));
  }

  /** The entries that still belong to an open week, including those that were missed. */
  expectedResets(): Map<PoolId, Announcement> {
    const prefix = EXPECTED_RESET("");
    return new Map(this.#all("SELECT name, value FROM setting WHERE substr(name, 1, ?1) = ?2 AND value IS NOT NULL", prefix.length, prefix).map(({ name, value }) => [(name as string).slice(prefix.length), JSON.parse(value as string) as Announcement]));
  }

  /** Every promotion that was ever recorded, with since when and until when it was. */
  promotions(): RecordedPromotion[] {
    return this.#recorded(PROMOTION(""));
  }

  /** Every estimate that an epic was given, with since when and until when it was. */
  estimates(): (Estimate & Since)[] {
    return this.#recorded<Estimate>(ESTIMATE(""));
  }

  /** Puts an epic's estimate in the place of the one before. The same one again changes nothing. */
  setEstimate(owner: Owner, estimate: Omit<Estimate, "of">, workspace: string, at: Seconds): void {
    this.transaction(() => {
      if (JSON.stringify(this.#setting(ESTIMATE(owner))?.value) !== JSON.stringify(estimate)) this.#set(ESTIMATE(owner), estimate, `workspace:${workspace}`, at);
    });
  }

  /** Sets some settings for a change, `null` to take one away, and gives what each was before. */
  changeSettings(settings: ReadonlyMap<string, unknown>, change: string, now: Seconds = 0): Replaced[] {
    return [...settings].map(([name, value]) => {
      const before = this.#setting(name);
      this.#set(name, value, change, now);
      if (name.startsWith("workspace:") && name.endsWith(":removed") && value !== null) {
        const workspace = name.slice("workspace:".length, -":removed".length);
        const { at } = value as RemovedWorkspace;
        const order = this.#nextNumber();
        this.#run("UPDATE workspace SET removed_at = ? WHERE id = ?", at, workspace);
        this.#run("UPDATE client_key SET until = ?, until_number = ? WHERE workspace = ? AND until IS NULL", at, order, workspace);
        this.#run("UPDATE workspace_account SET until = ?, until_number = ? WHERE workspace = ? AND until IS NULL", at, order, workspace);
        this.#run("INSERT INTO workspace_removal VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)", change, workspace, order, at);
        this.#run("UPDATE thread_move SET ended_at = ? WHERE workspace = ? AND ended_at IS NULL AND ran_at IS NULL", at, workspace);
      }
      return { name, before };
    });
  }

  /** Collects everything that undoing a change will write and checks each item for newer writes or conflicts, so check and write cannot differ. */
  #planPutBack({ id, replaced }: Change):
    | { readonly conflict: "changed" | "taken" }
    | {
        readonly conflict: null;
        readonly settings: readonly Replaced[];
        readonly workspace: { readonly id: string; readonly at: Seconds; readonly removalNumber: number; readonly activeClients: readonly string[]; readonly allClients: readonly string[]; readonly tokens: readonly string[] } | null;
      } {
    if (replaced === null || replaced.some(({ name }) => this.#setting(name)?.change !== id)) return { conflict: "changed" };
    const removed = replaced.find(({ name }) => name.startsWith("workspace:") && name.endsWith(":removed"));
    const state = removed === undefined ? null : (this.#setting(removed.name)?.value as RemovedWorkspace | null);
    if (removed === undefined || state === null) return { conflict: null, settings: replaced, workspace: null };

    const workspace = removed.name.slice("workspace:".length, -":removed".length);
    const { at, clients: activeClients } = state;
    const rem = this.#get("SELECT number FROM workspace_removal WHERE change = ? AND undone_at IS NULL AND rejoined_at IS NULL", id);
    if (rem === undefined || this.#get("SELECT removed_at FROM workspace WHERE id = ?", workspace)?.["removed_at"] !== at) return { conflict: "changed" };
    const removalNumber = rem["number"] as number;
    const joinings = this.#all("SELECT token, clients FROM joining WHERE workspace = ? ORDER BY number", workspace) as unknown as { token: string; clients: string }[];
    if (joinings.length === 0) return { conflict: "taken" };
    const tokens = joinings.map(({ token }) => token);
    const allClients = [...new Set([...activeClients, ...joinings.flatMap(({ clients }) => JSON.parse(clients) as string[])])];
    if (this.ownerOf(allClients, workspace) !== null) return { conflict: "taken" };
    if (activeClients.length > 0 && this.#get("SELECT 1 FROM client_key WHERE client IN (SELECT value FROM json_each(?)) AND workspace <> ? AND (until IS NULL OR until_number > ?)", JSON.stringify(activeClients), workspace, removalNumber) !== undefined) return { conflict: "taken" };
    if (tokens.length > 0 && this.#get("SELECT 1 FROM joining WHERE workspace <> ? AND token IN (SELECT value FROM json_each(?))", workspace, JSON.stringify(tokens)) !== undefined) return { conflict: "taken" };
    return { conflict: null, settings: replaced, workspace: { id: workspace, at, removalNumber, activeClients, allClients, tokens } };
  }

  /** Puts back what a change replaced, with what followed from it for the labels, and says whether it did. It changes nothing when something newer had set the same or took what it needs. */
  putBack(change: Change, by: string, undoneAt: Seconds = 0): "ok" | "changed" | "taken" {
    return this.transaction(() => {
      const plan = this.#planPutBack(change);
      if (plan.conflict !== null) return plan.conflict;
      const undoNumber = this.#nextNumber();
      for (const { name, before } of plan.settings) {
        if (before !== null) this.#set(name, before.value, before.change, undoneAt);
        else {
          this.#run("DELETE FROM setting WHERE name = ?", name);
          this.#recordSetting(name, null, undoneAt);
        }
      }
      if (plan.workspace !== null) {
        const { id: workspace, at, removalNumber, activeClients } = plan.workspace;
        this.#run("UPDATE workspace SET removed_at = NULL WHERE id = ?", workspace);
        this.#run("UPDATE workspace_account SET until = NULL, until_number = NULL WHERE workspace = ? AND until_number = ?", workspace, removalNumber);
        this.#run("UPDATE workspace_removal SET undone_at = ?, undone_number = ? WHERE change = ? AND undone_at IS NULL", undoneAt, undoNumber, change.id);
        for (const client of activeClients) {
          this.#run("UPDATE client_key SET until = NULL, until_number = NULL WHERE workspace = ? AND client = ? AND until_number = ?", workspace, client, removalNumber);
          const filled = this.#run("UPDATE usage SET workspace = ? WHERE client = ? AND workspace IS NULL AND start >= ?", workspace, client, at);
          this.#run("UPDATE OR REPLACE measured_session SET workspace = ? WHERE client = ? AND workspace = '' AND latest >= ?", workspace, client, at);
          if (filled > 0) this.#noteFilled();
        }
        if (activeClients.length > 0) this.#fillAccounts(workspace);
      }
      this.#run("UPDATE label_event SET undone_at = ?, undone_number = ? WHERE change = ? AND undone_at IS NULL", undoneAt, undoNumber, change.id);
      this.#run("UPDATE change SET undone_by = ?, replaced = NULL WHERE id = ?", by, change.id);
      return "ok";
    });
  }

  /** Forgets what changes replaced that cannot be undone any more, and deletes the T3 Code sessions of removed workspaces whose undo time is over. */
  forgetReplaced(now: Seconds): void {
    this.transaction(() => {
      this.#run("UPDATE change SET replaced = NULL WHERE replaced IS NOT NULL AND kept_until < ?", now);
      this.#run(
        `DELETE FROM joining WHERE workspace IN (
           SELECT id FROM workspace WHERE removed_at IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM setting JOIN change ON change.id = setting.change
               WHERE setting.name = 'workspace:' || workspace.id || ':removed' AND change.replaced IS NOT NULL
             )
         )`,
      );
    });
  }

  // What threads are for.

  addLabelEvent(event: LabelEvent, at: Seconds): void {
    this.transaction(() => {
      const order = this.#nextNumber();
      const add = (workspace: string | null, thread: string | null, part: string | null, value: string | null, isWhole: boolean | null, change: string | null, by: Speaker | null): void =>
        void this.#run("INSERT INTO label_event (number, at, kind, workspace, thread, part, value, whole, change, by, undone_at, undone_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)", order, at, event.kind, workspace, thread, part, value, isWhole === null ? null : Number(isWhole), change, by === null ? null : JSON.stringify(by));
      if (event.kind === "said") add(event.workspace, event.thread, event.part, event.value, null, null, event.by);
      else if (event.kind === "placed") add(event.workspace, event.thread, null, JSON.stringify(event.place), null, null, null);
      else if (event.kind === "covered") add(null, null, event.source, event.budget, event.isWhole, event.change, null);
      else add(event.workspace, event.thread, null, null, null, null, event.by);
    });
  }

  /** Names what `labelHistory` gives now, so that nobody has to read it again while it is the same. `null` while a change is under way, which can still be taken back. */
  labelEventsNow(): string | null {
    if (this.#db.isTransaction) return null;
    const { count, last, undone } = this.#get("SELECT count(*) AS count, max(number) AS last, count(undone_at) AS undone FROM label_event")!;
    return `${count} ${last} ${undone}`;
  }

  /** Everything active that says what threads are for, in the order in which it happened, or only some kinds of it. */
  labelEvents<Kind extends KnownEvent["kind"]>(...kinds: readonly Kind[]): (Extract<KnownEvent, { kind: Kind }> & { readonly at: Seconds })[] {
    return this.#db.prepared("SELECT at, kind, workspace, thread, part, value, whole, change FROM label_event WHERE undone_at IS NULL AND (?1 = '[]' OR kind IN (SELECT value FROM json_each(?1))) ORDER BY number").all(JSON.stringify(kinds)).map((row) => {
      const { at, kind, workspace, thread, part, value, whole, change } = row;
      if (kind === "covered") return { at, kind, source: part, budget: value, isWhole: whole === 1, change };
      if (kind === "placed") return { at, kind, workspace, thread, place: JSON.parse(value as string) as Place };
      return { at, kind, workspace, thread, part, value };
    }) as unknown as ReturnType<typeof this.labelEvents<Kind>>;
  }

  /** Every label event ever recorded, including those later undone with when and in what order they were undone, so past intervals and removal snapshots see what stood then. */
  labelHistory(): RecordedLabelEvent[] {
    return this.#db.prepared("SELECT number, at, undone_at AS undoneAt, undone_number AS undoneNumber, kind, workspace, thread, part, value, whole, change FROM label_event ORDER BY number").all().map((row) => {
      const { number, at, undoneAt, undoneNumber, kind, workspace, thread, part, value, whole, change } = row;
      if (kind === "covered") return { number, at, undoneAt, undoneNumber, kind, source: part, budget: value, isWhole: whole === 1, change };
      if (kind === "placed") return { number, at, undoneAt, undoneNumber, kind, workspace, thread, place: JSON.parse(value as string) as Place };
      return { number, at, undoneAt, undoneNumber, kind, workspace, thread, part, value };
    }) as unknown as RecordedLabelEvent[];
  }

  /** What was last said of a part of one thread's label, or `undefined` when nothing was, or it was taken away. */
  saidOf(workspace: string, thread: string, part: LabelPart): string | undefined {
    return (this.#get("SELECT value FROM label_event WHERE workspace = ? AND thread = ? AND part = ? AND kind = 'said' ORDER BY number DESC LIMIT 1", workspace, thread, part)?.["value"] as string | null | undefined) ?? undefined;
  }

  /** Whether a thread was ever said to be for an owner or was charged for it in a settled period, or the owner is an epic that was ever finished. */
  isKnownOwner(owner: string): boolean {
    return this.#get("SELECT 1 AS known FROM label_event WHERE value = ?1 AND ((kind = 'said' AND part = 'owner') OR kind = 'covered') UNION ALL SELECT 1 FROM period_charge WHERE owner = ?1 UNION ALL SELECT 1 FROM finish WHERE epic = ?1 LIMIT 1", owner) !== undefined;
  }

  /** Timestamp of the newest `said` label event recorded for a thread, or `null` when none was ever written. */
  latestSaidAt(workspace: string, thread: string): Seconds | null {
    const row = this.#get("SELECT max(at) AS at FROM label_event WHERE workspace = ? AND thread = ? AND kind = 'said'", workspace, thread);
    return (row?.["at"] as Seconds | null | undefined) ?? null;
  }

  /** Every work type that a thread was ever said to have. */
  workTypes(): string[] {
    return this.#all("SELECT DISTINCT value FROM label_event WHERE kind = 'said' AND part = 'work-type' AND value IS NOT NULL ORDER BY value").map(({ value }) => value as string);
  }

  /** Records a workflow that named itself in a start, updating its owner to the latest start's, under the shared action order number. */
  recordWorkflow(workspace: string, workflow: string, owner: Owner, at: Seconds): void {
    this.transaction(() => {
      if (!this.isJoined(workspace)) return;
      const number = this.#nextNumber();
      this.#run(
        "INSERT INTO workflow VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET owner = excluded.owner, at = excluded.at, number = excluded.number",
        workspace, workflow, owner, at, number,
      );
    });
  }

  /** Workflows of joined workspaces that named themselves in a start since any standing removal of their workspace (and at or after `since`, when given). */
  workflows(since?: Seconds): StoredWorkflow[] {
    if (since !== undefined) {
      return this.#all(
        `SELECT workflow.workspace, workflow.workflow, workflow.owner, workflow.at, workflow.number
         FROM workflow
         JOIN workspace ON workspace.id = workflow.workspace
         WHERE workspace.removed_at IS NULL
           AND workflow.at >= ?
           AND NOT EXISTS (
             SELECT 1 FROM workspace_removal
             WHERE workspace_removal.workspace = workflow.workspace
               AND workspace_removal.number > workflow.number
               AND workspace_removal.undone_number IS NULL
           )
         ORDER BY workflow.workflow, workflow.workspace`,
        since,
      ) as unknown as StoredWorkflow[];
    }
    return this.#all(
      `SELECT workflow.workspace, workflow.workflow, workflow.owner, workflow.at, workflow.number
       FROM workflow
       JOIN workspace ON workspace.id = workflow.workspace
       WHERE workspace.removed_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM workspace_removal
           WHERE workspace_removal.workspace = workflow.workspace
             AND workspace_removal.number > workflow.number
             AND workspace_removal.undone_number IS NULL
         )
       ORDER BY workflow.workflow, workflow.workspace`,
    ) as unknown as StoredWorkflow[];
  }

  /** Forgets workflows whose last start is older than `before`, but for those that are marked as ready. */
  forgetWorkflows(before: Seconds): void {
    this.#run("DELETE FROM workflow WHERE at < ? AND NOT EXISTS (SELECT 1 FROM setting WHERE substr(name, 1, 6) = 'ready:' AND json_extract(value, '$.work.workspace') = workflow.workspace AND json_extract(value, '$.work.workflow') = workflow.workflow)", before);
  }
}

const knownThreadOf = ({ provider_instance: instance, model, ...row }: Row): KnownThread => ({
  ...(row as unknown as Omit<KnownThread, "model">),
  ...(typeof instance === "string" && typeof model === "string" ? { model: { instance, model } } : {}),
});

const finishOf = ({ change, epic, name, returned, is_dismissed: isDismissed, workspace, thread, report, at, issuer, subject, person, kept_until: undoUntil, undone_at: undoneAt }: Row): StoredFinish =>
  ({ change, epic, name, returned: returned === null ? null : JSON.parse(returned as string), report: report === null ? null : { workspace, thread, id: report }, at, by: issuer === null ? null : { issuer, subject, name: person }, undoUntil, isDismissed: isDismissed === 1, undoneAt }) as unknown as StoredFinish;

const needOf = (row: Row): StoredNeed => ({
  number: row["number"] as number,
  workspace: row["workspace"] as string,
  thread: row["thread"] as string,
  changeId: row["change_id"] as string,
  heldRun: row["held_run"] as string | null,
  messageId: row["message_id"] as string,
  provider: row["provider"] as KnownProvider,
  instance: row["instance"] as string,
  model: row["model"] as string,
  at: row["at"] as Seconds,
  by: { issuer: row["issuer"] as string, subject: row["subject"] as string, name: row["name"] as string | null },
  askRun: row["ask_run"] as string | null,
  askBeganAt: row["ask_began_at"] as Seconds | null,
  answeredAt: row["answered_at"] as Seconds | null,
  answer: parseStoredNeedAnswer(row["answer"] as string | null),
});

const moveOf = (row: Row): StoredMove => ({
  number: row["number"] as number,
  workspace: row["workspace"] as string,
  thread: row["thread"] as string,
  kind: row["kind"] as StoredMove["kind"],
  changeId: row["change_id"] as string | null,
  heldRun: row["held_run"] as string,
  from: {
    provider: row["from_provider"] as KnownProvider,
    account: row["from_account"] as string,
    window: row["from_window"] as string,
    periodStart: row["from_period_start"] as Seconds | null,
    until: row["from_until"] as Seconds | null,
  },
  to: {
    provider: row["to_provider"] as KnownProvider,
    account: row["to_account"] as string,
    window: row["to_window"] as string,
    instance: row["to_instance"] as string,
    model: row["to_model"] as string,
  },
  at: row["at"] as Seconds,
  text: row["text"] as string,
  by: row["issuer"] === null ? null : { issuer: row["issuer"] as string, subject: row["subject"] as string, name: row["name"] as string | null },
  ranAt: row["ran_at"] as Seconds | null,
  endedAt: row["ended_at"] as Seconds | null,
});

const overrideOf = ({ number, id, change_id: changeId, workspace, thread, provider, model, amount, at, issuer, subject, name, withdrawn_at: withdrawnAt, withdrawn_number: withdrawnNumber, usd, expires_at: expiresAt, confirms_reservations: confirms }: Row, pools: readonly OverridePool[]): StoredOverride => ({
  number: number as number,
  id: id as OverrideId,
  changeId: changeId as string,
  workspace: workspace as string,
  thread: thread as string,
  provider: provider as KnownProvider,
  model: model as string,
  amount: JSON.parse(amount as string) as Amount,
  at: at as Seconds,
  by: { issuer: issuer as string, subject: subject as string, name: name as string | null },
  withdrawnAt: withdrawnAt as Seconds | null,
  withdrawnNumber: withdrawnNumber as number | null,
  usd: usd as number | null,
  expiresAt: expiresAt as Seconds | null,
  confirmsReservations: confirms === 1,
  pools,
});
