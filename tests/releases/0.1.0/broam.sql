-- The tables of Broam 0.1.0's broam.db, with what a short test left in them. A record of what was released: nothing changes it.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE interval (start INTEGER PRIMARY KEY) STRICT;
CREATE TABLE usage (
  -- The account and the workspace are those of then. A workspace that nobody had joined with the key yet is filled in when one does, and so is an account that nothing said.
  start INTEGER NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL, workspace TEXT, client TEXT, session TEXT, model TEXT,
  requests INTEGER NOT NULL, tokens INTEGER NOT NULL, price REAL NOT NULL, unpriced_tokens REAL NOT NULL
) STRICT;
CREATE INDEX usage_of_account ON usage (provider, account, start);
CREATE TABLE measured_model (hour INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, unpriced_tokens REAL NOT NULL, PRIMARY KEY (hour, provider, model)) STRICT, WITHOUT ROWID;
CREATE TABLE measured_session (workspace TEXT NOT NULL, client TEXT NOT NULL, session TEXT NOT NULL, latest INTEGER NOT NULL, PRIMARY KEY (workspace, client, session)) STRICT, WITHOUT ROWID;
CREATE TABLE account (provider TEXT PRIMARY KEY, id TEXT NOT NULL, since INTEGER NOT NULL) STRICT;
CREATE TABLE workspace_account (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, provider TEXT NOT NULL, account TEXT NOT NULL,
  since INTEGER NOT NULL, since_number INTEGER NOT NULL, until INTEGER, until_number INTEGER
) STRICT;
CREATE INDEX account_of_workspace ON workspace_account (workspace, provider);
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
CREATE INDEX reading_not_kept ON reading (provider, account, window, at) WHERE kept = 0;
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
CREATE INDEX charge_of_period ON period_charge (provider, account, window, end);
CREATE TABLE counted (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  period_start INTEGER NOT NULL, measured_from INTEGER NOT NULL, used REAL NOT NULL, loans REAL NOT NULL, lent TEXT NOT NULL,
  PRIMARY KEY (provider, account, window, interval)
) STRICT, WITHOUT ROWID;
CREATE TABLE paid (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  client TEXT, session TEXT, model TEXT, budget TEXT NOT NULL, kind TEXT NOT NULL, allowance TEXT, percent REAL NOT NULL
) STRICT;
CREATE INDEX paid_of_pool ON paid (provider, account, window, interval);
CREATE TABLE override (
  number INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE, change_id TEXT NOT NULL UNIQUE,
  workspace TEXT NOT NULL, thread TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  amount TEXT NOT NULL, at INTEGER NOT NULL,
  issuer TEXT NOT NULL, subject TEXT NOT NULL, name TEXT,
  withdrawn_at INTEGER, withdrawn_number INTEGER
) STRICT;
CREATE INDEX override_of_thread ON override (workspace, thread);
CREATE TABLE override_pool (
  override_id TEXT NOT NULL REFERENCES override(id) ON DELETE CASCADE,
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL,
  period_start INTEGER NOT NULL, until INTEGER NOT NULL, settled_used REAL,
  PRIMARY KEY (override_id, provider, account, window)
) STRICT;
CREATE INDEX override_of_pool ON override_pool (provider, account, window);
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
CREATE UNIQUE INDEX client_key_owner ON client_key (client) WHERE until IS NULL;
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
CREATE INDEX thread_move_of_thread ON thread_move (workspace, thread, number);
CREATE UNIQUE INDEX thread_move_active ON thread_move (workspace, thread, held_run) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX thread_move_change ON thread_move (change_id) WHERE change_id IS NOT NULL;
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
CREATE INDEX thread_need_of_thread ON thread_need (workspace, thread, number);
CREATE TABLE thread_session (workspace TEXT NOT NULL, session TEXT NOT NULL, thread TEXT NOT NULL, since INTEGER NOT NULL, since_number INTEGER NOT NULL, PRIMARY KEY (workspace, session, thread), FOREIGN KEY (workspace, thread) REFERENCES thread ON DELETE CASCADE) STRICT;
CREATE TABLE change (id TEXT PRIMARY KEY, action TEXT NOT NULL, at INTEGER NOT NULL, issuer TEXT, subject TEXT, name TEXT, sets_limit INTEGER NOT NULL, revises INTEGER NOT NULL, answer TEXT NOT NULL, replaced TEXT, kept_until INTEGER NOT NULL, undone_by TEXT) STRICT;
CREATE INDEX change_undoable ON change (kept_until) WHERE replaced IS NOT NULL;
CREATE TABLE finish (change TEXT PRIMARY KEY REFERENCES change DEFERRABLE INITIALLY DEFERRED, epic TEXT NOT NULL, name TEXT NOT NULL, returned TEXT, is_dismissed INTEGER NOT NULL, workspace TEXT, thread TEXT, report TEXT) STRICT;
CREATE UNIQUE INDEX finish_of_report ON finish (workspace, report) WHERE report IS NOT NULL;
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
CREATE INDEX label_event_of_change ON label_event (change) WHERE change IS NOT NULL;
CREATE INDEX label_said ON label_event (workspace, thread, part, number) WHERE kind = 'said';
CREATE TABLE workflow (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  workflow TEXT NOT NULL,
  owner TEXT NOT NULL,
  at INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (workspace, workflow)
) STRICT, WITHOUT ROWID;
CREATE TABLE recorded (number INTEGER PRIMARY KEY, name TEXT NOT NULL, value TEXT, at INTEGER NOT NULL) STRICT;
CREATE INDEX recorded_of_name ON recorded (name, number);
CREATE TABLE state (name TEXT PRIMARY KEY, value INTEGER) STRICT;
CREATE TABLE secret (name TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT;
INSERT INTO interval VALUES (1803891600);
INSERT INTO interval VALUES (1803891900);
INSERT INTO interval VALUES (1803892200);
INSERT INTO interval VALUES (1803892500);
INSERT INTO interval VALUES (1803892800);
INSERT INTO interval VALUES (1803893100);
INSERT INTO interval VALUES (1803893400);
INSERT INTO interval VALUES (1803893700);
INSERT INTO interval VALUES (1803894000);
INSERT INTO interval VALUES (1803894300);
INSERT INTO interval VALUES (1803894600);
INSERT INTO interval VALUES (1803894900);
INSERT INTO interval VALUES (1803895200);
INSERT INTO interval VALUES (1803895500);
INSERT INTO interval VALUES (1803895800);
INSERT INTO interval VALUES (1803896100);
INSERT INTO interval VALUES (1803896400);
INSERT INTO interval VALUES (1803896700);
INSERT INTO interval VALUES (1803897000);
INSERT INTO interval VALUES (1803897300);
INSERT INTO interval VALUES (1803897600);
INSERT INTO interval VALUES (1803897900);
INSERT INTO interval VALUES (1803898200);
INSERT INTO interval VALUES (1803898500);
INSERT INTO usage VALUES (1803891600, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803891900, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803892200, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803892500, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803892800, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803893100, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803893400, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803893700, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803894000, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803894300, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803894600, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803894900, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803895200, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803895500, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803895800, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803896100, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803896400, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803896700, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803897000, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803897300, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803897600, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803897900, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803898200, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO usage VALUES (1803898500, 'claude', 'claude-1', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 'claude-opus-5-6', 1, 1000, 3.333333333333333, 0);
INSERT INTO measured_model VALUES (1803891600, 'claude', 'claude-opus-5-6', 12, 0);
INSERT INTO measured_model VALUES (1803895200, 'claude', 'claude-opus-5-6', 12, 0);
INSERT INTO measured_session VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 'agents/build-box', 'd54754bc5a995d73c029404e8eab2b0a', 1803898500);
INSERT INTO account VALUES ('claude', 'claude-1', 1803898800);
INSERT INTO usage_limit VALUES ('claude', 'claude-1', '7d', 604800, NULL, NULL, 1803891899, 1803898800);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803891840, 0, 1804496400, 1, 1803891899);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803892140, 0, 1804496400, 1, 1803892199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803892440, 1, 1804496400, 1, 1803892499);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803892740, 1, 1804496400, 1, 1803892799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803893040, 1, 1804496400, 1, 1803893099);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803893340, 2, 1804496400, 1, 1803893399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803893640, 2, 1804496400, 1, 1803893699);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803893940, 2, 1804496400, 1, 1803893999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803894240, 3, 1804496400, 1, 1803894299);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803894540, 3, 1804496400, 1, 1803894599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803894840, 3, 1804496400, 1, 1803894899);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803895140, 4, 1804496400, 1, 1803895199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803895440, 4, 1804496400, 1, 1803895499);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803895740, 4, 1804496400, 1, 1803895799);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803896040, 5, 1804496400, 1, 1803896099);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803896340, 5, 1804496400, 1, 1803896399);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803896640, 5, 1804496400, 1, 1803896699);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803896940, 6, 1804496400, 1, 1803896999);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803897240, 6, 1804496400, 1, 1803897299);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803897540, 6, 1804496400, 1, 1803897599);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803897840, 7, 1804496400, 1, 1803897899);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803898140, 7, 1804496400, 1, 1803898199);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803898440, 7, 1804496400, 1, 1803898499);
INSERT INTO reading VALUES ('claude', 'claude-1', '7d', 1803898740, 8, 1804496400, 1, 1803898799);
INSERT INTO override VALUES (7, 'override-1', '597800de-eacf-4686-8f13-1251a1342fa5', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'storefront-1', 'claude', 'claude-opus-5-6', '5', 1803898800, 'https://id.example.com', '248289761001', 'Ana Lee', NULL, NULL);
INSERT INTO override_pool VALUES ('override-1', 'claude', 'claude-1', '7d', 1803891600, 1804496400, NULL);
INSERT INTO workspace VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 1803891600, NULL);
INSERT INTO joining VALUES (1, 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'ad2e6682547b3c5e12c5a76c6ef8efd4e93378c5a2154772f29d02bcf3dad1a7', 'build-box', 'http://127.0.0.1:34407', '{"example":true}', '["agents/build-box"]');
INSERT INTO client_key VALUES ('agents/build-box', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 1803891600, 1, NULL, NULL);
INSERT INTO project VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 'shop', 'shop');
INSERT INTO thread VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 'storefront-1', 'shop', 'storefront-1', NULL, NULL, 'run-storefront-1-1803891600', 1803891600, 'run-storefront-1-1803891600', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 'e842cbe2-2df8-429b-adc3-ab2d5a2e3082', 'shop', '', NULL, NULL, NULL, NULL, NULL, 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 'e842cbe2-2df8-429b-adc3-ab2d5a2e3082', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_model VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 'storefront-1', 'claude', 'claudeAgent', 'claude-opus-5-6');
INSERT INTO thread_session VALUES ('bffd244a-f513-4595-9b0f-cb7c7143498c', 'd54754bc5a995d73c029404e8eab2b0a', 'storefront-1', 1803898800, 6);
INSERT INTO change VALUES ('736b2c5e-65c3-413f-a7bc-6684f62ccf74', 'budget.add', 1803891600, 'https://id.example.com', '248289761001', 'Ana Lee', 1, 1, '{"undo-until":"2027-03-01T09:10:00Z","budget":"storefront","division":{"revision":2,"pools":[],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":40,"least":0,"most":90,"share-beside-epics":40,"lends":true,"covers":[{"kind":"project","workspace":"bffd244a-f513-4595-9b0f-cb7c7143498c","project":"shop"}],"estimate":null,"pools":[]},{"id":"unassigned","name":"Unassigned","product":null,"share":50,"least":null,"most":null,"share-beside-epics":50,"lends":true,"covers":[],"estimate":null,"pools":[]}],"reserve":{"share":10,"least":0,"most":60,"pools":[]},"caps":[]}}', NULL, 1803892200, NULL);
INSERT INTO change VALUES ('597800de-eacf-4686-8f13-1251a1342fa5', 'override.grant', 1803898800, 'https://id.example.com', '248289761001', 'Ana Lee', 0, 0, '{"undo-until":null,"override":{"id":"override-1","thread":{"workspace":"bffd244a-f513-4595-9b0f-cb7c7143498c","thread":"storefront-1"},"title":"storefront-1","budget":{"id":"storefront","name":"Storefront"},"by":"Ana Lee","at":"2027-03-01T11:00:00Z","amount":5,"state":"open","pools":[{"pool":{"id":"claude/7d","provider":"claude","name":"Claude"},"used":0,"until":"2027-03-08T09:00:00Z"}]}}', NULL, 1803899400, NULL);
INSERT INTO setting VALUES ('budget:storefront', '"Storefront"', '736b2c5e-65c3-413f-a7bc-6684f62ccf74');
INSERT INTO setting VALUES ('covers:storefront', '["[\"project\",\"bffd244a-f513-4595-9b0f-cb7c7143498c\",\"shop\"]"]', '736b2c5e-65c3-413f-a7bc-6684f62ccf74');
INSERT INTO setting VALUES ('share:budget:storefront', '40', '736b2c5e-65c3-413f-a7bc-6684f62ccf74');
INSERT INTO setting VALUES ('cover:["project","bffd244a-f513-4595-9b0f-cb7c7143498c","shop"]', '"storefront"', '736b2c5e-65c3-413f-a7bc-6684f62ccf74');
INSERT INTO setting VALUES ('keeps:storefront', NULL, '736b2c5e-65c3-413f-a7bc-6684f62ccf74');
INSERT INTO label_event VALUES (2, 1803891600, 'placed', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'storefront-1', NULL, '{"project":"shop","parent":null,"group":null}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (3, 1803891600, 'placed', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'e842cbe2-2df8-429b-adc3-ab2d5a2e3082', NULL, '{"project":"shop","parent":null,"group":null}', NULL, NULL, NULL, NULL, NULL);
INSERT INTO label_event VALUES (4, 1803891600, 'covered', NULL, NULL, '["project","bffd244a-f513-4595-9b0f-cb7c7143498c","shop"]', 'storefront', 1, '736b2c5e-65c3-413f-a7bc-6684f62ccf74', NULL, NULL, NULL);
INSERT INTO label_event VALUES (5, 1803891600, 'said', 'bffd244a-f513-4595-9b0f-cb7c7143498c', 'storefront-1', 'work-type', 'building', NULL, NULL, '{"workspace":"bffd244a-f513-4595-9b0f-cb7c7143498c"}', NULL, NULL);
INSERT INTO state VALUES ('order', 7);
INSERT INTO state VALUES ('division-revision', 2);
INSERT INTO state VALUES ('started-at', 1803898800);
INSERT INTO state VALUES ('intervals-from', 1803891600);
INSERT INTO state VALUES ('intervals-to', 1803898800);
INSERT INTO state VALUES ('xolotl-silent-since', NULL);
INSERT INTO secret VALUES ('caller', X'a3d68e9cb549ffb80a0aa3e41ff053555cdadba6b02c5ea9ccbe50a4daa729cb');
PRAGMA application_id = 1114795347;
PRAGMA user_version = 1;
COMMIT;
