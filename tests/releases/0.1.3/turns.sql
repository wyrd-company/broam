-- The tables of Broam 0.1.3's turns.db, with what a short test left in them: a settled week, an open one, and limits by type of work. A record of what was released: nothing changes it.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE turn (
  workspace TEXT NOT NULL, run TEXT NOT NULL, thread TEXT NOT NULL, decision TEXT NOT NULL, at INTEGER NOT NULL, why TEXT, clearSince INTEGER, end_acted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace, run)
) STRICT, WITHOUT ROWID;
CREATE TABLE wait (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL, began INTEGER NOT NULL, state TEXT NOT NULL,
  since INTEGER NOT NULL, pool TEXT NOT NULL, reasons TEXT NOT NULL, reopens TEXT, model TEXT,
  is_person INTEGER NOT NULL DEFAULT 0, is_automation INTEGER NOT NULL DEFAULT 0, ended_move INTEGER,
  PRIMARY KEY (workspace, thread)
) STRICT, WITHOUT ROWID;
CREATE TABLE hold (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, thread TEXT NOT NULL, state TEXT NOT NULL, gone_at INTEGER, hold TEXT NOT NULL) STRICT;
CREATE TABLE claim (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT, after TEXT, at INTEGER NOT NULL, ended_at INTEGER, budget TEXT NOT NULL, parts TEXT NOT NULL, releases TEXT NOT NULL
) STRICT;
CREATE TABLE pending_send (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, message_id TEXT NOT NULL, at INTEGER NOT NULL, budget TEXT NOT NULL, pools TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, message_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE asking (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, at INTEGER NOT NULL, unasked INTEGER NOT NULL, since INTEGER,
  PRIMARY KEY (workspace, instance)
) STRICT, WITHOUT ROWID;
CREATE TABLE start (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  request_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  is_named INTEGER NOT NULL DEFAULT 1,
  project TEXT,
  work_type TEXT NOT NULL,
  models TEXT NOT NULL,
  requested_thread TEXT,
  for_thread TEXT,
  delegated INTEGER NOT NULL,
  launch_id TEXT,
  workflow TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_asked_at INTEGER NOT NULL,
  admitted_at INTEGER,
  chosen_instance TEXT,
  chosen_model TEXT,
  thread_id TEXT,
  command_id TEXT,
  message_id TEXT,
  reserved TEXT NOT NULL,
  releases TEXT NOT NULL,
  run_id TEXT,
  run_began_at INTEGER,
  run_ended_at INTEGER,
  labelled_at INTEGER,
  withdrawn_at INTEGER,
  child_gone INTEGER NOT NULL DEFAULT 0,
  UNIQUE (workspace, request_id)
) STRICT;
CREATE TABLE run_span (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL,
  provider TEXT, model TEXT, origin TEXT, kind TEXT NOT NULL DEFAULT 'ordinary',
  need_number INTEGER, need_admitted_at INTEGER, refused_at INTEGER,
  began_at INTEGER NOT NULL, ended_at INTEGER,
  began_ms INTEGER NOT NULL, ended_ms INTEGER,
  PRIMARY KEY (workspace, thread, run)
) STRICT, WITHOUT ROWID;
CREATE TABLE workspace_driver (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, provider TEXT NOT NULL,
  PRIMARY KEY (workspace, instance)
) STRICT, WITHOUT ROWID;
CREATE TABLE question (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, number INTEGER NOT NULL,
  held_run TEXT, message TEXT NOT NULL, run TEXT, began INTEGER,
  agent TEXT, session TEXT, model TEXT, bound_from INTEGER, state TEXT NOT NULL,
  PRIMARY KEY (workspace, thread)
) STRICT, WITHOUT ROWID;
CREATE TABLE gate_state (
  budget TEXT NOT NULL,
  pool TEXT NOT NULL,
  state TEXT NOT NULL,
  number INTEGER NOT NULL,
  at INTEGER NOT NULL,
  gate TEXT,
  published_number INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (budget, pool)
) STRICT, WITHOUT ROWID;
CREATE TABLE release (
  number INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL, work TEXT NOT NULL,
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL, ended_at INTEGER,
  has_run INTEGER NOT NULL DEFAULT 0, idle_since INTEGER, launch TEXT NOT NULL, launch_number INTEGER NOT NULL, launches INTEGER NOT NULL,
  has_begun INTEGER NOT NULL DEFAULT 0, is_done INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE notice (id TEXT PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
CREATE INDEX hold_of_thread ON hold (workspace, thread);
CREATE INDEX hold_there ON hold (state) WHERE state <> 'gone';
CREATE UNIQUE INDEX claim_of_run ON claim (workspace, thread, coalesce(run, ''));
CREATE INDEX start_of_thread ON start (workspace, thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX start_of_message ON start (workspace, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX start_of_launch ON start (launch_id) WHERE launch_id IS NOT NULL;
CREATE INDEX start_waiting ON start (created_at) WHERE status = 'waiting';
CREATE INDEX start_waiting_active ON start (last_asked_at, created_at) WHERE status = 'waiting';
CREATE INDEX start_reserved ON start (admitted_at) WHERE status = 'admitted' AND reserved <> '{}';
CREATE INDEX start_delegated_unmatched ON start (workspace, for_thread, request_id) WHERE delegated = 1 AND status = 'admitted' AND thread_id IS NULL;
CREATE INDEX start_delegated_seen ON start (workspace, thread_id) WHERE delegated = 1 AND thread_id IS NOT NULL;
CREATE INDEX run_span_of_thread ON run_span (workspace, thread, began_at);
CREATE INDEX release_of_item ON release (item, number);
INSERT INTO asking VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', '', 1798778312168, 0, NULL);
INSERT INTO start VALUES ('start-23194b74b5f8ab5700c39e6d801e2b42', 'bbe56d3e-3325-4607-af44-1c236428d3cc', 'task-1', 'storefront', 1, NULL, 'review', '[{"instance":"claudeAgent","model":"claude-opus-5-6"}]', NULL, NULL, 0, NULL, NULL, 'admitted', 1804503600, 1804503600, 1804503600, 'claudeAgent', 'claude-opus-5-6', 'broam-23194b74b5f8ab5700c39e6d801e2b42', 'broam-23194b74b5f8ab5700c39e6d801e2b42-command', 'broam-23194b74b5f8ab5700c39e6d801e2b42-message', '{}', '{}', NULL, NULL, NULL, NULL, NULL, 0);
INSERT INTO workspace_driver VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'antigravity', 'antigravity');
INSERT INTO workspace_driver VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'claudeAgent', 'claude');
INSERT INTO workspace_driver VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'claudeAgent_off', 'claude');
INSERT INTO workspace_driver VALUES ('bbe56d3e-3325-4607-af44-1c236428d3cc', 'codex', 'codex');
COMMIT;
PRAGMA application_id = 1114795348;
PRAGMA user_version = 1;
