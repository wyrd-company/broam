-- The tables of Broam 0.1.3's broam.db, with what a short test left in them: a settled week, an open one, and limits by type of work. A record of what was released: nothing changes it.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE interval (start INTEGER PRIMARY KEY) STRICT;
CREATE TABLE usage (
  -- The account and the workspace are those of then. A workspace that nobody had joined with the key yet is filled in when one does, and so is an account that nothing said.
  start INTEGER NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL, workspace TEXT, client TEXT, session TEXT, model TEXT,
  requests INTEGER NOT NULL, tokens INTEGER NOT NULL, price REAL NOT NULL, unpriced_tokens REAL NOT NULL
) STRICT;
CREATE TABLE measured_model (hour INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, unpriced_tokens REAL NOT NULL, PRIMARY KEY (hour, provider, model)) STRICT, WITHOUT ROWID;
CREATE TABLE measured_session (workspace TEXT NOT NULL, client TEXT NOT NULL, session TEXT NOT NULL, latest INTEGER NOT NULL, PRIMARY KEY (workspace, client, session)) STRICT, WITHOUT ROWID;
CREATE TABLE account (provider TEXT PRIMARY KEY, id TEXT NOT NULL, since INTEGER NOT NULL) STRICT;
CREATE TABLE workspace_account (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, provider TEXT NOT NULL, account TEXT NOT NULL,
  since INTEGER NOT NULL, since_number INTEGER NOT NULL, until INTEGER, until_number INTEGER
) STRICT;
CREATE TABLE usage_limit (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, length INTEGER,
  -- Where the last settled period left off, as JSON: {at, readFrom, ended: {resetsAt, used}}, and what was learned until then: {since, stretches: [number], low: [{since, to, figure}]}.
  beginning TEXT, learned TEXT,
  -- When a reading that is kept first showed it with its length, and until when its intervals were gone through, each once.
  known INTEGER, reached INTEGER,
  PRIMARY KEY (provider, account, window)
) STRICT;
CREATE TABLE reading (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, at INTEGER NOT NULL,
  used REAL NOT NULL, resets_at INTEGER, kept INTEGER NOT NULL, known INTEGER NOT NULL,
  PRIMARY KEY (provider, account, window, at)
) STRICT, WITHOUT ROWID;
CREATE TABLE reported_reading (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, length INTEGER,
  at INTEGER NOT NULL, used REAL NOT NULL, resets_at INTEGER, known INTEGER NOT NULL,
  PRIMARY KEY (provider, account, window, at)
) STRICT, WITHOUT ROWID;
CREATE TABLE held_reset (provider TEXT NOT NULL, expires_at INTEGER, count INTEGER NOT NULL) STRICT;
CREATE TABLE period (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
  resets_at INTEGER NOT NULL, measured_from INTEGER NOT NULL, measured_to INTEGER NOT NULL,
  used REAL NOT NULL, before REAL NOT NULL, outside REAL, work_per_percent REAL,
  PRIMARY KEY (provider, account, window, end)
) STRICT;
CREATE TABLE period_charge (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, end INTEGER NOT NULL,
  latest INTEGER NOT NULL, workspace TEXT, client TEXT, session TEXT, model TEXT, owner TEXT, work_type TEXT, operator TEXT, work REAL NOT NULL, percent REAL NOT NULL,
  -- What of "percent" an allowance paid, and not the budget's share or a loan.
  paid REAL NOT NULL,
  FOREIGN KEY (provider, account, window, end) REFERENCES period ON DELETE CASCADE
) STRICT;
CREATE TABLE counted (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  period_start INTEGER NOT NULL, measured_from INTEGER NOT NULL, used REAL NOT NULL, loans REAL NOT NULL, lent TEXT NOT NULL,
  PRIMARY KEY (provider, account, window, interval)
) STRICT, WITHOUT ROWID;
CREATE TABLE paid (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  client TEXT, session TEXT, model TEXT, budget TEXT NOT NULL, kind TEXT NOT NULL, allowance TEXT, percent REAL NOT NULL
) STRICT;
CREATE TABLE override (
  number INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE, change_id TEXT NOT NULL UNIQUE,
  workspace TEXT NOT NULL, thread TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  amount TEXT NOT NULL, at INTEGER NOT NULL,
  issuer TEXT NOT NULL, subject TEXT NOT NULL, name TEXT,
  withdrawn_at INTEGER, withdrawn_number INTEGER
) STRICT;
CREATE TABLE override_pool (
  override_id TEXT NOT NULL REFERENCES override(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL,
  period_start INTEGER NOT NULL, until INTEGER NOT NULL, settled_used REAL,
  PRIMARY KEY (override_id, provider, account, window)
) STRICT;
CREATE TABLE borrower (pool TEXT PRIMARY KEY, borrower TEXT NOT NULL) STRICT;
CREATE TABLE narrowed (pool TEXT PRIMARY KEY, narrowed TEXT NOT NULL) STRICT;
CREATE TABLE workspace (id TEXT PRIMARY KEY, joined_at INTEGER NOT NULL, removed_at INTEGER) STRICT;
CREATE TABLE joining (
  number INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, address TEXT NOT NULL, session TEXT NOT NULL, clients TEXT NOT NULL
) STRICT;
CREATE TABLE client_key (
  client TEXT NOT NULL, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  since INTEGER NOT NULL, since_number INTEGER NOT NULL, until INTEGER, until_number INTEGER
) STRICT;
CREATE TABLE workspace_removal (
  change TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  number INTEGER NOT NULL, at INTEGER NOT NULL, settled_to INTEGER,
  undone_at INTEGER, undone_number INTEGER, rejoined_at INTEGER, rejoined_number INTEGER
) STRICT;
CREATE TABLE removed_charge (
  change TEXT NOT NULL REFERENCES workspace_removal ON DELETE CASCADE,
  interval INTEGER NOT NULL, client TEXT NOT NULL, session TEXT NOT NULL,
  workspace TEXT NOT NULL, thread TEXT, owner TEXT, work_type TEXT, operator TEXT,
  PRIMARY KEY (change, interval, client, session)
) STRICT, WITHOUT ROWID;
CREATE TABLE project (workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (workspace, id)) STRICT;
CREATE TABLE thread_group (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TABLE thread (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL,
  project TEXT NOT NULL, title TEXT NOT NULL, parent TEXT, thread_group TEXT,
  latest_run TEXT, latest_run_at INTEGER, sessions_read_for TEXT,
  provider_instance TEXT, model TEXT,
  PRIMARY KEY (workspace, id)
) STRICT;
CREATE TABLE thread_model (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, provider TEXT NOT NULL,
  provider_instance TEXT NOT NULL, model TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, provider),
  FOREIGN KEY (workspace, thread) REFERENCES thread ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE thread_move (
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
CREATE TABLE thread_need (
  number INTEGER PRIMARY KEY,
  workspace TEXT NOT NULL, thread TEXT NOT NULL,
  change_id TEXT NOT NULL UNIQUE,
  held_run TEXT, message_id TEXT NOT NULL,
  provider TEXT NOT NULL, instance TEXT NOT NULL, model TEXT NOT NULL,
  at INTEGER NOT NULL,
  issuer TEXT NOT NULL, subject TEXT NOT NULL, name TEXT,
  ask_run TEXT, ask_began_at INTEGER, answered_at INTEGER, answer TEXT
) STRICT;
CREATE TABLE thread_session (workspace TEXT NOT NULL, session TEXT NOT NULL, thread TEXT NOT NULL, since INTEGER NOT NULL, since_number INTEGER NOT NULL, PRIMARY KEY (workspace, session, thread), FOREIGN KEY (workspace, thread) REFERENCES thread ON DELETE CASCADE) STRICT;
CREATE TABLE change (id TEXT PRIMARY KEY, action TEXT NOT NULL, at INTEGER NOT NULL, issuer TEXT, subject TEXT, name TEXT, sets_limit INTEGER NOT NULL, revises INTEGER NOT NULL, answer TEXT NOT NULL, replaced TEXT, kept_until INTEGER NOT NULL, undone_by TEXT) STRICT;
CREATE TABLE finish (change TEXT PRIMARY KEY REFERENCES change DEFERRABLE INITIALLY DEFERRED, epic TEXT NOT NULL, name TEXT NOT NULL, returned TEXT, is_dismissed INTEGER NOT NULL, workspace TEXT, thread TEXT, report TEXT) STRICT;
CREATE TABLE setting (name TEXT PRIMARY KEY, value TEXT, change TEXT NOT NULL) STRICT;
CREATE TABLE label_event (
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
CREATE TABLE workflow (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  workflow TEXT NOT NULL,
  owner TEXT NOT NULL,
  at INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (workspace, workflow)
) STRICT, WITHOUT ROWID;
CREATE TABLE recorded (number INTEGER PRIMARY KEY, name TEXT NOT NULL, value TEXT, at INTEGER NOT NULL) STRICT;
CREATE TABLE state (name TEXT PRIMARY KEY, value INTEGER) STRICT;
CREATE TABLE secret (name TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT;
CREATE INDEX usage_of_account ON usage (provider, account, start);
CREATE INDEX account_of_workspace ON workspace_account (workspace, provider);
CREATE INDEX reading_not_kept ON reading (provider, account, window, at) WHERE kept = 0;
CREATE INDEX charge_of_period ON period_charge (provider, account, window, end);
CREATE INDEX paid_of_pool ON paid (provider, account, window, interval);
CREATE INDEX override_of_thread ON override (workspace, thread);
CREATE INDEX override_of_pool ON override_pool (provider, account, window);
CREATE UNIQUE INDEX client_key_owner ON client_key (client) WHERE until IS NULL;
CREATE INDEX thread_move_of_thread ON thread_move (workspace, thread, number);
CREATE UNIQUE INDEX thread_move_active ON thread_move (workspace, thread, held_run) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX thread_move_change ON thread_move (change_id) WHERE change_id IS NOT NULL;
CREATE INDEX thread_need_of_thread ON thread_need (workspace, thread, number);
CREATE INDEX change_undoable ON change (kept_until) WHERE replaced IS NOT NULL;
CREATE UNIQUE INDEX finish_of_report ON finish (workspace, report) WHERE report IS NOT NULL;
CREATE INDEX label_event_of_change ON label_event (change) WHERE change IS NOT NULL;
CREATE INDEX label_said ON label_event (workspace, thread, part, number) WHERE kind = 'said';
CREATE INDEX recorded_of_name ON recorded (name, number);
INSERT INTO interval WITH RECURSIVE every(start) AS (SELECT 1803891600 UNION ALL SELECT start + 300 FROM every WHERE start < 1804517700) SELECT start FROM every;
INSERT INTO usage VALUES (1803891600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803891600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803891600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803898800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803898800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803898800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803906000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803906000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803906000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803913200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803913200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803913200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803920400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803920400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803920400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803927600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803927600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803927600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803934800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803934800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803934800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803942000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803942000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803942000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803949200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803949200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803949200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803956400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803956400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803956400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803963600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803963600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803963600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803970800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803970800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803970800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803978000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803978000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803978000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803985200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803985200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803985200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803992400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803992400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803992400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1803999600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803999600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1803999600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804006800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804006800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804006800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804014000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804014000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804014000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804021200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804021200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804021200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804028400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804028400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804028400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804035600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804035600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804035600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804042800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804042800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804042800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804050000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804050000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804050000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804057200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804057200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804057200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804064400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804064400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804064400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804071600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804071600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804071600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804078800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804078800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804078800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804086000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804086000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804086000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804093200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804093200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804093200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804100400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804100400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804100400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804107600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804107600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804107600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804114800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804114800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804114800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804122000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804122000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804122000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804129200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804129200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804129200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804136400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804136400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804136400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804143600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804143600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804143600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804150800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804150800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804150800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804158000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804158000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804158000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804165200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804165200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804165200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804172400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804172400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804172400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804179600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804179600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804179600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804186800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804186800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804186800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804194000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804194000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804194000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804201200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804201200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804201200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804208400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804208400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804208400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804215600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804215600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804215600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804222800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804222800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804222800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804230000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804230000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804230000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804237200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804237200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804237200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804244400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804244400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804244400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804251600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804251600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804251600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804258800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804258800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804258800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804266000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804266000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804266000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804273200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804273200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804273200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804280400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804280400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804280400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804287600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804287600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804287600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804294800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804294800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804294800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804302000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804302000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804302000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804309200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804309200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804309200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804316400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804316400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804316400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804323600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804323600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804323600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804330800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804330800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804330800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804338000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804338000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804338000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804345200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804345200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804345200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804352400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804352400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804352400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804359600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804359600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804359600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804366800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804366800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804366800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804374000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804374000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804374000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804381200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804381200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804381200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804388400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804388400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804388400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804395600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804395600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804395600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804402800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804402800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804402800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804410000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804410000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804417200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804417200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804424400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804424400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804431600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804431600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804438800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804438800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804446000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804446000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804453200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804453200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804460400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804460400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804467600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804467600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804474800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804474800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804482000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804482000, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804489200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 2, 0);
INSERT INTO usage VALUES (1804489200, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 1, 0);
INSERT INTO usage VALUES (1804496400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 10, 0);
INSERT INTO usage VALUES (1804496400, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 10, 0);
INSERT INTO usage VALUES (1804503600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 10, 0);
INSERT INTO usage VALUES (1804503600, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 10, 0);
INSERT INTO usage VALUES (1804510800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 10, 0);
INSERT INTO usage VALUES (1804510800, 'claude', 'claude-1', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', 1, 1000, 10, 0);
INSERT INTO measured_model VALUES (1803891600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803898800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803906000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803913200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803920400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803927600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803934800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803942000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803949200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803956400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803963600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803970800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803978000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803985200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803992400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1803999600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804006800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804014000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804021200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804028400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804035600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804042800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804050000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804057200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804064400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804071600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804078800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804086000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804093200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804100400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804107600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804114800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804122000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804129200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804136400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804143600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804150800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804158000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804165200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804172400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804179600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804186800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804194000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804201200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804208400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804215600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804222800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804230000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804237200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804244400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804251600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804258800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804266000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804273200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804280400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804287600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804294800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804302000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804309200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804316400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804323600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804330800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804338000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804345200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804352400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804359600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804366800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804374000, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804381200, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804388400, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804395600, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804402800, 'claude', 'claude-opus-5-6', 3, 0);
INSERT INTO measured_model VALUES (1804410000, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804417200, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804424400, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804431600, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804438800, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804446000, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804453200, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804460400, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804467600, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804474800, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804482000, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804489200, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804496400, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804503600, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_model VALUES (1804510800, 'claude', 'claude-opus-5-6', 2, 0);
INSERT INTO measured_session VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 1804402800);
INSERT INTO measured_session VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 1804510800);
INSERT INTO measured_session VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 1804510800);
INSERT INTO account VALUES ('claude', 'claude-1', 1804410000);
INSERT INTO usage_limit VALUES ('claude', 'claude-1', '7d', 604800, '{"at":1804496400,"readFrom":1804496400,"ended":{"resetsAt":1804496400,"used":39}}', '{"since":1803898740,"stretches":[9,10,10,10,10,10,10],"low":[]}', 1803898799, 1804518000);
INSERT INTO usage_limit VALUES ('claude', 'claude-1', '7d-fable', 604800, '{"at":1804496400,"readFrom":1804496400,"ended":{"resetsAt":1804496400,"used":0}}', NULL, 1803898799, 1804518000);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803898740, 0, 1804496400, 1, 1803898799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803905940, 1, 1804496400, 1, 1803905999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803913140, 1, 1804496400, 1, 1803913199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803920340, 2, 1804496400, 1, 1803920399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803927540, 2, 1804496400, 1, 1803927599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803934740, 3, 1804496400, 1, 1803934799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803941940, 3, 1804496400, 1, 1803941999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803949140, 4, 1804496400, 1, 1803949199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803956340, 4, 1804496400, 1, 1803956399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803963540, 5, 1804496400, 1, 1803963599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803970740, 5, 1804496400, 1, 1803970799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803977940, 6, 1804496400, 1, 1803977999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803985140, 6, 1804496400, 1, 1803985199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803992340, 7, 1804496400, 1, 1803992399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803999540, 7, 1804496400, 1, 1803999599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804006740, 8, 1804496400, 1, 1804006799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804013940, 8, 1804496400, 1, 1804013999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804021140, 9, 1804496400, 1, 1804021199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804028340, 9, 1804496400, 1, 1804028399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804035540, 10, 1804496400, 1, 1804035599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804042740, 10, 1804496400, 1, 1804042799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804049940, 11, 1804496400, 1, 1804049999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804057140, 11, 1804496400, 1, 1804057199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804064340, 12, 1804496400, 1, 1804064399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804071540, 12, 1804496400, 1, 1804071599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804078740, 13, 1804496400, 1, 1804078799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804085940, 13, 1804496400, 1, 1804085999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804093140, 14, 1804496400, 1, 1804093199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804100340, 14, 1804496400, 1, 1804100399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804107540, 15, 1804496400, 1, 1804107599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804114740, 15, 1804496400, 1, 1804114799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804121940, 16, 1804496400, 1, 1804121999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804129140, 16, 1804496400, 1, 1804129199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804136340, 17, 1804496400, 1, 1804136399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804143540, 17, 1804496400, 1, 1804143599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804150740, 18, 1804496400, 1, 1804150799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804157940, 18, 1804496400, 1, 1804157999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804165140, 19, 1804496400, 1, 1804165199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804172340, 19, 1804496400, 1, 1804172399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804179540, 20, 1804496400, 1, 1804179599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804186740, 20, 1804496400, 1, 1804186799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804193940, 21, 1804496400, 1, 1804193999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804201140, 21, 1804496400, 1, 1804201199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804208340, 22, 1804496400, 1, 1804208399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804215540, 22, 1804496400, 1, 1804215599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804222740, 23, 1804496400, 1, 1804222799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804229940, 23, 1804496400, 1, 1804229999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804237140, 24, 1804496400, 1, 1804237199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804244340, 24, 1804496400, 1, 1804244399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804251540, 25, 1804496400, 1, 1804251599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804258740, 25, 1804496400, 1, 1804258799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804265940, 26, 1804496400, 1, 1804265999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804273140, 26, 1804496400, 1, 1804273199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804280340, 27, 1804496400, 1, 1804280399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804287540, 27, 1804496400, 1, 1804287599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804294740, 28, 1804496400, 1, 1804294799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804301940, 28, 1804496400, 1, 1804301999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804309140, 29, 1804496400, 1, 1804309199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804316340, 29, 1804496400, 1, 1804316399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804323540, 30, 1804496400, 1, 1804323599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804330740, 30, 1804496400, 1, 1804330799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804337940, 31, 1804496400, 1, 1804337999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804345140, 31, 1804496400, 1, 1804345199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804352340, 32, 1804496400, 1, 1804352399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804359540, 32, 1804496400, 1, 1804359599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804366740, 33, 1804496400, 1, 1804366799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804373940, 33, 1804496400, 1, 1804373999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804381140, 34, 1804496400, 1, 1804381199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804388340, 34, 1804496400, 1, 1804388399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804395540, 35, 1804496400, 1, 1804395599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804402740, 35, 1804496400, 1, 1804402799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804409940, 36, 1804496400, 1, 1804409999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804417140, 36, 1804496400, 1, 1804417199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804424340, 36, 1804496400, 1, 1804424399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804431540, 36, 1804496400, 1, 1804431599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804438740, 37, 1804496400, 1, 1804438799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804445940, 37, 1804496400, 1, 1804445999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804453140, 37, 1804496400, 1, 1804453199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804460340, 38, 1804496400, 1, 1804460399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804467540, 38, 1804496400, 1, 1804467599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804474740, 38, 1804496400, 1, 1804474799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804481940, 39, 1804496400, 1, 1804481999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804489140, 39, 1804496400, 1, 1804489199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804496340, 39, 1804496400, 1, 1804496399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804503540, 2, 1805101200, 1, 1804503599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804510740, 4, 1805101200, 1, 1804510799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1804517940, 6, 1805101200, 1, 1804517999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803898740, 0, 1804496400, 1, 1803898799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803905940, 0, 1804496400, 1, 1803905999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803913140, 0, 1804496400, 1, 1803913199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803920340, 0, 1804496400, 1, 1803920399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803927540, 0, 1804496400, 1, 1803927599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803934740, 0, 1804496400, 1, 1803934799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803941940, 0, 1804496400, 1, 1803941999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803949140, 0, 1804496400, 1, 1803949199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803956340, 0, 1804496400, 1, 1803956399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803963540, 0, 1804496400, 1, 1803963599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803970740, 0, 1804496400, 1, 1803970799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803977940, 0, 1804496400, 1, 1803977999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803985140, 0, 1804496400, 1, 1803985199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803992340, 0, 1804496400, 1, 1803992399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1803999540, 0, 1804496400, 1, 1803999599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804006740, 0, 1804496400, 1, 1804006799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804013940, 0, 1804496400, 1, 1804013999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804021140, 0, 1804496400, 1, 1804021199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804028340, 0, 1804496400, 1, 1804028399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804035540, 0, 1804496400, 1, 1804035599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804042740, 0, 1804496400, 1, 1804042799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804049940, 0, 1804496400, 1, 1804049999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804057140, 0, 1804496400, 1, 1804057199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804064340, 0, 1804496400, 1, 1804064399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804071540, 0, 1804496400, 1, 1804071599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804078740, 0, 1804496400, 1, 1804078799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804085940, 0, 1804496400, 1, 1804085999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804093140, 0, 1804496400, 1, 1804093199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804100340, 0, 1804496400, 1, 1804100399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804107540, 0, 1804496400, 1, 1804107599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804114740, 0, 1804496400, 1, 1804114799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804121940, 0, 1804496400, 1, 1804121999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804129140, 0, 1804496400, 1, 1804129199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804136340, 0, 1804496400, 1, 1804136399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804143540, 0, 1804496400, 1, 1804143599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804150740, 0, 1804496400, 1, 1804150799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804157940, 0, 1804496400, 1, 1804157999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804165140, 0, 1804496400, 1, 1804165199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804172340, 0, 1804496400, 1, 1804172399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804179540, 0, 1804496400, 1, 1804179599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804186740, 0, 1804496400, 1, 1804186799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804193940, 0, 1804496400, 1, 1804193999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804201140, 0, 1804496400, 1, 1804201199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804208340, 0, 1804496400, 1, 1804208399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804215540, 0, 1804496400, 1, 1804215599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804222740, 0, 1804496400, 1, 1804222799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804229940, 0, 1804496400, 1, 1804229999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804237140, 0, 1804496400, 1, 1804237199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804244340, 0, 1804496400, 1, 1804244399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804251540, 0, 1804496400, 1, 1804251599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804258740, 0, 1804496400, 1, 1804258799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804265940, 0, 1804496400, 1, 1804265999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804273140, 0, 1804496400, 1, 1804273199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804280340, 0, 1804496400, 1, 1804280399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804287540, 0, 1804496400, 1, 1804287599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804294740, 0, 1804496400, 1, 1804294799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804301940, 0, 1804496400, 1, 1804301999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804309140, 0, 1804496400, 1, 1804309199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804316340, 0, 1804496400, 1, 1804316399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804323540, 0, 1804496400, 1, 1804323599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804330740, 0, 1804496400, 1, 1804330799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804337940, 0, 1804496400, 1, 1804337999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804345140, 0, 1804496400, 1, 1804345199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804352340, 0, 1804496400, 1, 1804352399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804359540, 0, 1804496400, 1, 1804359599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804366740, 0, 1804496400, 1, 1804366799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804373940, 0, 1804496400, 1, 1804373999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804381140, 0, 1804496400, 1, 1804381199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804388340, 0, 1804496400, 1, 1804388399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804395540, 0, 1804496400, 1, 1804395599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804402740, 0, 1804496400, 1, 1804402799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804409940, 0, 1804496400, 1, 1804409999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804417140, 0, 1804496400, 1, 1804417199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804424340, 0, 1804496400, 1, 1804424399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804431540, 0, 1804496400, 1, 1804431599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804438740, 0, 1804496400, 1, 1804438799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804445940, 0, 1804496400, 1, 1804445999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804453140, 0, 1804496400, 1, 1804453199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804460340, 0, 1804496400, 1, 1804460399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804467540, 0, 1804496400, 1, 1804467599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804474740, 0, 1804496400, 1, 1804474799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804481940, 0, 1804496400, 1, 1804481999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804489140, 0, 1804496400, 1, 1804489199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804496340, 0, 1804496400, 1, 1804496399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804503540, 0, 1805101200, 1, 1804503599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804510740, 0, 1805101200, 1, 1804510799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d-fable', 1804517940, 0, 1805101200, 1, 1804517999);
INSERT INTO period VALUES ('claude', 'claude-1', '7d', 1803891600, 1804496400, 1804496400, 1803898740, 1804496400, 39, 0, 0, 10);
INSERT INTO period VALUES ('claude', 'claude-1', '7d-fable', 1803891600, 1804496400, 1804496400, 1803898740, 1804496400, 0, 0, 0, NULL);
INSERT INTO period_charge VALUES ('claude', 'claude-1', '7d', 1804496400, 1804489200, 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 'storefront', 'building', 'ana', 166, 16.557544757033195, 0);
INSERT INTO period_charge VALUES ('claude', 'claude-1', '7d', 1804496400, 1804402800, 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '2d7d91cfa7893bca5ff63fc888bd1eba', 'claude-opus-5-6', 'storefront/checkout-epic', 'review', NULL, 142, 14.163682864450081, 0);
INSERT INTO period_charge VALUES ('claude', 'claude-1', '7d', 1804496400, 1804489200, 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'agents/build-box', '7aa69c15a4843980acd34cd3a4847fa2', 'claude-opus-5-6', NULL, NULL, NULL, 83, 8.278772378516598, 0);
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804503600, 1804496400, 1804496400, 2, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804503900, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804504200, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804504500, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804504800, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804505100, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804505400, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804505700, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804506000, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804506300, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804506600, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804506900, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804507200, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804507500, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804507800, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804508100, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804508400, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804508700, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804509000, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804509300, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804509600, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804509900, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804510200, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804510500, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804510800, 1804496400, 1804496400, 4, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804511100, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804511400, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804511700, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804512000, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804512300, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804512600, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804512900, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804513200, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804513500, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804513800, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804514100, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804514400, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804514700, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804515000, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804515300, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804515600, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804515900, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804516200, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804516500, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804516800, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804517100, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804517400, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO counted VALUES ('claude', 'claude-1', '7d', 1804517700, 1804496400, 1804496400, 6, 0, '{}');
INSERT INTO paid VALUES ('claude', 'claude-1', '7d', 1804503600, 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 'storefront', 'override', 'override-1', 0.5);
INSERT INTO paid VALUES ('claude', 'claude-1', '7d', 1804510800, 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 'storefront', 'override', 'override-1', 0.6666666666666666);
INSERT INTO override VALUES (16, 'override-1', '2fd984fc-1c74-4980-b76d-e129c9619beb', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'storefront-1', 'claude', 'claude-opus-5-6', '5', 1804503600, 'https://id.example.com', '248289761001', 'Ana Lee', NULL, NULL);
INSERT INTO override_pool VALUES ('override-1', 'claude', 'claude-1', '7d', 1804496400, 1805101200, NULL);
INSERT INTO workspace VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 1803891600, NULL);
INSERT INTO joining VALUES (1, 'bbe56d3e-3325-4607-af44-1c236428d3cc', '05a41bd48d986d9c2ef195d8693329996eab87f71b1bc553c5e9e15b3e68cbeb', 'build-box', 'http://127.0.0.1:43735', '{"example":true}', '["agents/build-box"]');
INSERT INTO client_key VALUES ('agents/build-box', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 1803891600, 1, NULL, NULL);
INSERT INTO project VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'shop', 'shop');
INSERT INTO project VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'docs', 'docs');
INSERT INTO thread_group VALUES ('g-checkout', 'Checkout');
INSERT INTO thread VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'storefront-1', 'shop', 'storefront-1', NULL, NULL, 'run-storefront-1-1803891600', 1803891600, 'run-storefront-1-1803891600', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'bf13e826-2e88-4c5c-ae2f-74767832ddbd', 'shop', '', NULL, NULL, NULL, NULL, NULL, 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'checkout-1', 'shop', 'checkout-1', NULL, 'g-checkout', 'run-checkout-1-1803891600', 1803891600, 'run-checkout-1-1803891600', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', '8fa1c4e5-5b07-49f6-b26e-c315b308f277', 'shop', '', NULL, NULL, NULL, NULL, NULL, 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'docs-1', 'docs', 'docs-1', NULL, NULL, 'run-docs-1-1803891600', 1803891600, 'run-docs-1-1803891600', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', '901c56b3-25bf-490d-8fb3-ae44f3bc78c4', 'shop', '', NULL, NULL, NULL, NULL, NULL, 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', '8fa1c4e5-5b07-49f6-b26e-c315b308f277', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', '901c56b3-25bf-490d-8fb3-ae44f3bc78c4', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'bf13e826-2e88-4c5c-ae2f-74767832ddbd', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'checkout-1', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'docs-1', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'storefront-1', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_session VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', '2d7d91cfa7893bca5ff63fc888bd1eba', 'checkout-1', 1804410000, 13);
INSERT INTO thread_session VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', '7aa69c15a4843980acd34cd3a4847fa2', 'docs-1', 1804410000, 14);
INSERT INTO thread_session VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'd54754bc5a995d73c029404e8eab2b0a', 'storefront-1', 1804410000, 15);
INSERT INTO change VALUES ('a7e8ff2b-a780-4f20-bf3a-612c69b1a27b', 'budget.add', 1803891600, 'https://id.example.com', '248289761001', 'Ana Lee', 1, 1, '{"undo-until":"2027-03-01T09:10:00Z","budget":"storefront","division":{"revision":2,"pools":[],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":40,"least":0,"most":90,"share-beside-epics":40,"lends":true,"covers":[{"kind":"project","workspace":"bbe56d3e-3325-4607-af44-1c236428d3cc","project":"shop"}],"estimate":null,"pools":[]},{"id":"unassigned","name":"Unassigned","product":null,"share":50,"least":null,"most":null,"share-beside-epics":50,"lends":true,"covers":[],"estimate":null,"pools":[]}],"reserve":{"share":10,"least":0,"most":60,"pools":[]},"caps":[]}}', NULL, 1803892200, NULL);
INSERT INTO change VALUES ('d898ace4-f84d-4bfd-8163-f6c251d00a1a', 'budget.add', 1803891600, 'https://id.example.com', '248289761001', 'Ana Lee', 1, 1, '{"undo-until":"2027-03-01T09:10:00Z","budget":"storefront/checkout-epic","division":{"revision":3,"pools":[],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":40,"least":10,"most":90,"share-beside-epics":30,"lends":true,"covers":[{"kind":"project","workspace":"bbe56d3e-3325-4607-af44-1c236428d3cc","project":"shop"}],"estimate":null,"pools":[]},{"id":"storefront/checkout-epic","name":"Checkout","product":"storefront","share":10,"least":0,"most":40,"share-beside-epics":10,"lends":true,"covers":[{"kind":"thread-group","thread-group":"g-checkout"}],"estimate":null,"pools":[]},{"id":"unassigned","name":"Unassigned","product":null,"share":50,"least":null,"most":null,"share-beside-epics":50,"lends":true,"covers":[],"estimate":null,"pools":[]}],"reserve":{"share":10,"least":0,"most":60,"pools":[]},"caps":[]}}', NULL, 1803892200, NULL);
INSERT INTO change VALUES ('999246a8-9d32-476d-b541-4fefbf201411', 'shares.save', 1804410000, 'https://id.example.com', '248289761001', 'Ana Lee', 1, 1, '{"undo-until":"2027-03-07T09:10:00Z","division":{"revision":4,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":36,"estimated":false,"read-at":"2027-03-07T08:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":77.1,"forecast":42,"above-reserve":48,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":true,"has-models":true},{"id":"claude/7d-fable","provider":"claude","name":"Claude Fable","window":"7d-fable","used":0,"estimated":false,"read-at":"2027-03-07T08:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":77.1,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":true,"has-models":false}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":40,"least":10,"most":90,"share-beside-epics":30,"lends":true,"covers":[{"kind":"project","workspace":"bbe56d3e-3325-4607-af44-1c236428d3cc","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":0,"most":90,"used":28.8,"forecast":33.6,"own":{"share":30,"used":14.4,"line":25.7,"forecast":16.8,"leaves":13.2,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"claude/7d-fable","share":40,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":30,"used":0,"line":25.7,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"storefront/checkout-epic","name":"Checkout","product":"storefront","share":10,"least":0,"most":40,"share-beside-epics":10,"lends":true,"covers":[{"kind":"thread-group","thread-group":"g-checkout"}],"estimate":null,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":40,"used":14.4,"forecast":16.8,"own":{"share":10,"used":14.4,"line":8.6,"forecast":16.8,"leaves":0,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":{"borrowed":4.4,"from":[],"open-now":35.9,"by-the-reset":50.4},"lent":0,"back-from-reserve":0}},{"pool":"claude/7d-fable","share":10,"differs":false,"least":0,"most":40,"used":0,"forecast":null,"own":{"share":10,"used":0,"line":8.6,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":50,"least":null,"most":null,"share-beside-epics":50,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":null,"most":null,"used":7.2,"forecast":8.4,"own":{"share":50,"used":7.2,"line":42.9,"forecast":8.4,"leaves":41.6,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"claude/7d-fable","share":50,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":42.9,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":60,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":60,"left":10},{"pool":"claude/7d-fable","share":10,"differs":false,"least":0,"most":60,"left":10}]},"caps":[{"work-type":"dependency-updates","share":3,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":5,"differs":true,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"claude/7d-fable","share":3,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"review","share":100,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":20,"differs":true,"least":0,"most":100,"used":14.4,"state":"open","reopens":null},{"pool":"claude/7d-fable","share":100,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]}]}}', NULL, 1804410600, NULL);
INSERT INTO change VALUES ('2fd984fc-1c74-4980-b76d-e129c9619beb', 'override.grant', 1804503600, 'https://id.example.com', '248289761001', 'Ana Lee', 0, 0, '{"undo-until":null,"override":{"id":"override-1","thread":{"workspace":"bbe56d3e-3325-4607-af44-1c236428d3cc","thread":"storefront-1"},"title":"storefront-1","budget":{"id":"storefront","name":"Storefront"},"by":"Ana Lee","at":"2027-03-08T11:00:00Z","amount":5,"state":"open","pools":[{"pool":{"id":"claude/7d","provider":"claude","name":"Claude"},"used":0,"until":"2027-03-15T09:00:00Z"}]}}', NULL, 1804504200, NULL);
INSERT INTO setting VALUES ('budget:storefront', '"Storefront"', 'a7e8ff2b-a780-4f20-bf3a-612c69b1a27b');
INSERT INTO setting VALUES ('covers:storefront', '["[\"project\",\"bbe56d3e-3325-4607-af44-1c236428d3cc\",\"shop\"]"]', 'a7e8ff2b-a780-4f20-bf3a-612c69b1a27b');
INSERT INTO setting VALUES ('share:budget:storefront', '40', 'a7e8ff2b-a780-4f20-bf3a-612c69b1a27b');
INSERT INTO setting VALUES ('cover:["project","bbe56d3e-3325-4607-af44-1c236428d3cc","shop"]', '"storefront"', 'a7e8ff2b-a780-4f20-bf3a-612c69b1a27b');
INSERT INTO setting VALUES ('keeps:storefront', NULL, 'a7e8ff2b-a780-4f20-bf3a-612c69b1a27b');
INSERT INTO setting VALUES ('budget:storefront/checkout-epic', '"Checkout"', 'd898ace4-f84d-4bfd-8163-f6c251d00a1a');
INSERT INTO setting VALUES ('covers:storefront/checkout-epic', '["[\"thread-group\",\"g-checkout\"]"]', 'd898ace4-f84d-4bfd-8163-f6c251d00a1a');
INSERT INTO setting VALUES ('share:budget:storefront/checkout-epic', '10', 'd898ace4-f84d-4bfd-8163-f6c251d00a1a');
INSERT INTO setting VALUES ('cover:["thread-group","g-checkout"]', '"storefront/checkout-epic"', 'd898ace4-f84d-4bfd-8163-f6c251d00a1a');
INSERT INTO setting VALUES ('keeps:storefront/checkout-epic', NULL, 'd898ace4-f84d-4bfd-8163-f6c251d00a1a');
INSERT INTO setting VALUES ('end:storefront/checkout-epic', NULL, 'd898ace4-f84d-4bfd-8163-f6c251d00a1a');
INSERT INTO setting VALUES ('share:cap:dependency-updates', '3', '999246a8-9d32-476d-b541-4fefbf201411');
INSERT INTO setting VALUES ('share:cap:dependency-updates@claude/7d', '5', '999246a8-9d32-476d-b541-4fefbf201411');
INSERT INTO setting VALUES ('share:cap:review', '100', '999246a8-9d32-476d-b541-4fefbf201411');
INSERT INTO setting VALUES ('share:cap:review@claude/7d', '20', '999246a8-9d32-476d-b541-4fefbf201411');
INSERT INTO label_event VALUES (2, 1803891600, 'placed', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'storefront-1', NULL, '{"project":"shop","parent":null,"group":null}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (3, 1803891600, 'placed', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'bf13e826-2e88-4c5c-ae2f-74767832ddbd', NULL, '{"project":"shop","parent":null,"group":null}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (4, 1803891600, 'placed', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'checkout-1', NULL, '{"project":"shop","parent":null,"group":"g-checkout"}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (5, 1803891600, 'placed', 'bbe56d3e-3325-4607-af44-1c236428d3cc', '8fa1c4e5-5b07-49f6-b26e-c315b308f277', NULL, '{"project":"shop","parent":null,"group":null}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (6, 1803891600, 'placed', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'docs-1', NULL, '{"project":"docs","parent":null,"group":null}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (7, 1803891600, 'placed', 'bbe56d3e-3325-4607-af44-1c236428d3cc', '901c56b3-25bf-490d-8fb3-ae44f3bc78c4', NULL, '{"project":"shop","parent":null,"group":null}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (8, 1803891600, 'said', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'storefront-1', 'work-type', 'building', NULL, NULL, '{"workspace":"bbe56d3e-3325-4607-af44-1c236428d3cc"}', NULL, NULL);
INSERT INTO label_event VALUES (9, 1803891600, 'said', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'storefront-1', 'operator', 'ana', NULL, NULL, '{"workspace":"bbe56d3e-3325-4607-af44-1c236428d3cc"}', NULL, NULL);
INSERT INTO label_event VALUES (10, 1803891600, 'said', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'checkout-1', 'work-type', 'review', NULL, NULL, '{"workspace":"bbe56d3e-3325-4607-af44-1c236428d3cc"}', NULL, NULL);
INSERT INTO label_event VALUES (11, 1803891600, 'covered', NULL, NULL, '["project","bbe56d3e-3325-4607-af44-1c236428d3cc","shop"]', 'storefront', 1, 'a7e8ff2b-a780-4f20-bf3a-612c69b1a27b', NULL, NULL, NULL);
INSERT INTO label_event VALUES (12, 1803891600, 'covered', NULL, NULL, '["thread-group","g-checkout"]', 'storefront/checkout-epic', 1, 'd898ace4-f84d-4bfd-8163-f6c251d00a1a', NULL, NULL, NULL);
INSERT INTO state VALUES ('order', 16);
INSERT INTO state VALUES ('division-revision', 4);
INSERT INTO state VALUES ('started-at', 1804410000);
INSERT INTO state VALUES ('first-reading claude/claude-1/7d', 1803898740);
INSERT INTO state VALUES ('first-reading claude/claude-1/7d-fable', 1803898740);
INSERT INTO state VALUES ('intervals-from', 1803891600);
INSERT INTO state VALUES ('intervals-to', 1804518000);
INSERT INTO state VALUES ('xolotl-silent-since', NULL);
INSERT INTO secret VALUES ('caller', X'cc4bb3f613fb66d7bed12a3b1678b4803e7af3de5714435cd2ee2d8f41e898fd');
COMMIT;
PRAGMA application_id = 1114795347;
PRAGMA user_version = 1;
