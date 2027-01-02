/** The ID of Unassigned, which every store has from its beginning. */
export const UNASSIGNED_BUDGET = "bdg_unassigned";

/**
 * The tables of `broam.db` that came with 0.3.0. A new file gets them after the others, and one of 0.2 in its migration. So once
 * 0.3.0 is released nothing here changes: a later version changes them in a migration of its own, and gives new files what came of it.
 */
export const BUDGET_TABLES = `
-- Every budget that there ever was, under an ID that is never used again. "kind" is "system" for Unassigned alone, "ongoing" or "epic", and "status" is "active", "closed" or "merged". "share" is in percent of combined capacity, or of its parent for a sub-slice. "rules_json" is the "Rules" of the HTTP API, or its "Places" for a sub-slice. "auto_close_grant" is JSON: {kind: "thread", workspace, thread}.
CREATE TABLE budget (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  parent_id TEXT REFERENCES budget(id), priority INTEGER NOT NULL DEFAULT 0,
  share REAL NOT NULL, lends INTEGER NOT NULL, never_borrows INTEGER NOT NULL, rules_json TEXT NOT NULL,
  outcomes TEXT, github_url TEXT, thread_group TEXT, estimate_usd REAL, tasks_total INTEGER, tasks_done INTEGER,
  auto_close_grant TEXT,
  -- When it was last reopened or converted from an epic, in Unix seconds. A Kynes token that was not issued later cannot close it. NULL when it never was.
  close_authority_from INTEGER,
  merged_into TEXT REFERENCES budget(id), created_at INTEGER NOT NULL, closed_at INTEGER
) STRICT;
CREATE INDEX budget_of_parent ON budget (parent_id) WHERE parent_id IS NOT NULL;
-- Where a path of 0.2, such as "storefront/checkout", leads for good. "is_direct" is 0 for an epic that had no budget, whose work counts in its product's.
CREATE TABLE budget_alias (legacy_owner TEXT PRIMARY KEY, budget_id TEXT NOT NULL REFERENCES budget(id), is_direct INTEGER NOT NULL DEFAULT 1) STRICT;
-- What each budget used in intervals that are deleted, in US dollars at list price. With what the kept ones have, it is all that it ever used.
CREATE TABLE budget_lifetime_spend (budget_id TEXT PRIMARY KEY REFERENCES budget(id), pre_retention_usd REAL NOT NULL DEFAULT 0) STRICT;
-- Each cut of a share after which what was used before counts by the larger share.
CREATE TABLE budget_grandfather (id TEXT PRIMARY KEY, budget_id TEXT NOT NULL REFERENCES budget(id), cut_at INTEGER NOT NULL, old_share REAL NOT NULL, new_share REAL NOT NULL) STRICT;
CREATE INDEX grandfather_of_budget ON budget_grandfather (budget_id, cut_at);
-- Each interval once it was counted for combined capacity: what all weeks that are known took together then, in US dollars for seven days, or NULL, and who lent what was borrowed in it, as JSON: {budget: usd}.
CREATE TABLE combined_interval (start INTEGER PRIMARY KEY, capacity_usd REAL, lent_json TEXT NOT NULL) STRICT;
-- Shares for later. "status" is "pending", "applied", "blocked" or "cancelled".
CREATE TABLE share_schedule (
  id TEXT PRIMARY KEY, budget_id TEXT NOT NULL REFERENCES budget(id), target_share REAL NOT NULL, effective_at INTEGER NOT NULL,
  grandfather_spent INTEGER NOT NULL, change_set_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', applied_at INTEGER
) STRICT;
CREATE INDEX schedule_to_come ON share_schedule (effective_at) WHERE status IN ('pending', 'blocked');
-- Every share that a budget had, each from a time until the next.
CREATE TABLE share_history (budget_id TEXT NOT NULL REFERENCES budget(id), effective_at INTEGER NOT NULL, share REAL NOT NULL, PRIMARY KEY (budget_id, effective_at)) STRICT;
-- How each budget stood in a calendar week, from Monday 00:00 UTC. A row is worked out again until it is frozen, before the first interval of its week is deleted.
CREATE TABLE weekly_snapshot (
  week_start INTEGER NOT NULL, budget_id TEXT NOT NULL REFERENCES budget(id), name TEXT NOT NULL, kind TEXT NOT NULL,
  share REAL NOT NULL, capacity_usd REAL, used_usd REAL NOT NULL, lent_usd REAL NOT NULL, borrowed_usd REAL NOT NULL, expired_usd REAL NOT NULL, override_usd REAL NOT NULL,
  frozen INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (week_start, budget_id)
) STRICT;
-- The same weeks by "repo", "provider" and "work_type", which is the "dimension".
CREATE TABLE weekly_breakdown (
  week_start INTEGER NOT NULL, dimension TEXT NOT NULL, key TEXT NOT NULL, used_usd REAL NOT NULL, unassigned_usd REAL NOT NULL, override_usd REAL NOT NULL,
  frozen INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (week_start, dimension, key)
) STRICT;
-- What is known of a thread that says which budget it counts in. "declared_budget" is what it declared, or what an agent or a workflow had labelled it with in 0.2. Broam can know a thread's label before T3 Code shows the thread.
CREATE TABLE thread_meta (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, repo TEXT, project TEXT, thread_group TEXT, declared_budget TEXT REFERENCES budget(id), updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, thread)
) STRICT;
-- The list of types of work. "review_needed" is 1 for one that the update from 0.2 took over and that may be a step of a task.
CREATE TABLE work_type (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT NOT NULL, review_needed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, archived_at INTEGER) STRICT;
-- Changes that are made together or not at all, from a person or an agent, until somebody decides and after that. "workspace" and "thread" are those of the agent.
CREATE TABLE change_set (
  id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, fingerprint TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, author_json TEXT NOT NULL, workspace TEXT, thread TEXT,
  base_revision INTEGER NOT NULL, supersedes_change_set_id TEXT, supersedes_revision INTEGER, superseded_by TEXT, rationale TEXT NOT NULL, operations_json TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, decided_at INTEGER, decided_by_json TEXT, decision_note TEXT
) STRICT;
CREATE INDEX change_set_pending ON change_set (fingerprint) WHERE status = 'pending';
-- The threads that are to be told what became of a change set, each until it was.
CREATE TABLE change_set_subscriber (
  change_set_id TEXT NOT NULL REFERENCES change_set(id), workspace TEXT NOT NULL, thread TEXT NOT NULL,
  pending_notice TEXT, wake_attempt INTEGER NOT NULL DEFAULT 0, notified_at INTEGER, next_try_at INTEGER,
  PRIMARY KEY (change_set_id, workspace, thread)
) STRICT;
-- Everything that was changed, by whom. "diff_json" is the "FieldChanges" of the HTTP API. Nothing changes or deletes a row.
CREATE TABLE audit_event (id TEXT PRIMARY KEY, at INTEGER NOT NULL, actor_json TEXT NOT NULL, origin TEXT NOT NULL, change_set_id TEXT, summary TEXT NOT NULL, diff_json TEXT NOT NULL) STRICT;
CREATE INDEX audit_event_at ON audit_event (at);
-- The budget that an operator set for a thread. "change_set_id" is NULL for what a person had set in 0.2.
CREATE TABLE thread_attribution (workspace TEXT NOT NULL, thread TEXT NOT NULL, budget_id TEXT NOT NULL REFERENCES budget(id), set_at INTEGER NOT NULL, change_set_id TEXT, PRIMARY KEY (workspace, thread)) STRICT;
-- Parts of providers' shorter limits that are kept for a budget at set times.
CREATE TABLE time_reservation (
  id TEXT PRIMARY KEY, budget_id TEXT NOT NULL REFERENCES budget(id), name TEXT NOT NULL,
  -- JSON: ["claude", "codex", "antigravity"], or ["*"] for all.
  providers_json TEXT NOT NULL,
  -- From 1 to 80 percent of each shorter limit.
  reserved_pct REAL NOT NULL,
  -- "recurring", with "days_json" such as [1,2,3,4,5] and "start_local" such as "13:00", or "once", with "start_at".
  kind TEXT NOT NULL, tz TEXT NOT NULL, days_json TEXT, start_local TEXT, start_at INTEGER, duration_min INTEGER NOT NULL,
  -- After how many minutes without work of the budget the rest is given back.
  release_idle_min INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
) STRICT;
-- Who is signed in to the web interface. "id" is the digest of what the cookie has, never that itself.
CREATE TABLE oidc_session (id TEXT PRIMARY KEY, issuer TEXT NOT NULL, client_id TEXT NOT NULL, subject TEXT NOT NULL, name TEXT, claims_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE INDEX oidc_session_end ON oidc_session (expires_at);
`;

/** What a new store has in them. Before a person has set anything, the reserve has 10% and Unassigned the rest. */
export const FIRST_BUDGET = `
INSERT INTO budget (id, kind, status, name, description, share, lends, never_borrows, rules_json, created_at)
  VALUES ('${UNASSIGNED_BUDGET}', 'system', 'active', 'Unassigned', '', 90, 1, 0, '{"work-types":[],"thread-groups":[],"repos":[],"projects":[],"workspaces":[],"operator":null}', unixepoch());
INSERT INTO budget_alias VALUES ('unassigned', '${UNASSIGNED_BUDGET}', 1);
INSERT INTO share_history VALUES ('${UNASSIGNED_BUDGET}', unixepoch(), 90);
`;
