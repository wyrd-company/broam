-- Broam 0.2.0's turns.db, which that version wrote: seven weeks of two products, their epics and what else 0.2 knows, in made-up figures. A record of what was released: nothing changes it.
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE asking (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, at INTEGER NOT NULL, unasked INTEGER NOT NULL, since INTEGER, latest INTEGER,
  PRIMARY KEY (workspace, instance)
) STRICT, WITHOUT ROWID;
INSERT INTO "asking" VALUES('5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','',1798896416060,0,NULL,NULL);
CREATE TABLE claim (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT, after TEXT, at INTEGER NOT NULL, ended_at INTEGER, budget TEXT NOT NULL, parts TEXT NOT NULL, releases TEXT NOT NULL
) STRICT;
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
INSERT INTO "gate_state" VALUES('extra','antigravity/3p-weekly','removed',1,1807542000,NULL,1);
INSERT INTO "gate_state" VALUES('extra','antigravity/gemini-weekly','removed',1,1807542000,NULL,1);
INSERT INTO "gate_state" VALUES('extra','claude/7d','removed',1,1807542000,NULL,1);
INSERT INTO "gate_state" VALUES('extra','claude/7d-fable','removed',1,1807542000,NULL,1);
INSERT INTO "gate_state" VALUES('extra','codex/7d','removed',1,1807542000,NULL,1);
INSERT INTO "gate_state" VALUES('gizmo','antigravity/3p-weekly','removed',1,1804827600,NULL,1);
INSERT INTO "gate_state" VALUES('gizmo','antigravity/gemini-weekly','removed',1,1804827600,NULL,1);
INSERT INTO "gate_state" VALUES('gizmo','claude/7d','removed',1,1804827600,NULL,1);
INSERT INTO "gate_state" VALUES('gizmo','claude/7d-fable','removed',1,1804827600,NULL,1);
INSERT INTO "gate_state" VALUES('gizmo','codex/7d','removed',1,1804827600,NULL,1);
INSERT INTO "gate_state" VALUES('guides','antigravity/3p-weekly','open',0,1803898800,'{"budget":"guides","pool":"antigravity/3p-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('guides','antigravity/gemini-weekly','open',0,1803898800,'{"budget":"guides","pool":"antigravity/gemini-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('guides','claude/7d','open',0,1803898800,'{"budget":"guides","pool":"claude/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('guides','claude/7d-fable','open',0,1803898800,'{"budget":"guides","pool":"claude/7d-fable","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('guides','codex/7d','open',0,1803898800,'{"budget":"guides","pool":"codex/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('maintenance','antigravity/3p-weekly','open',0,1803898800,'{"budget":"maintenance","pool":"antigravity/3p-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('maintenance','antigravity/gemini-weekly','open',0,1803898800,'{"budget":"maintenance","pool":"antigravity/gemini-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('maintenance','claude/7d','open',0,1803898800,'{"budget":"maintenance","pool":"claude/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('maintenance','claude/7d-fable','open',0,1803898800,'{"budget":"maintenance","pool":"claude/7d-fable","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('maintenance','codex/7d','open',0,1803898800,'{"budget":"maintenance","pool":"codex/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront','antigravity/3p-weekly','open',0,1803898800,'{"budget":"storefront","pool":"antigravity/3p-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront','antigravity/gemini-weekly','open',0,1803898800,'{"budget":"storefront","pool":"antigravity/gemini-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront','claude/7d','open',0,1803898800,'{"budget":"storefront","pool":"claude/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront','claude/7d-fable','open',0,1803898800,'{"budget":"storefront","pool":"claude/7d-fable","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront','codex/7d','open',0,1803898800,'{"budget":"storefront","pool":"codex/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront/checkout','antigravity/3p-weekly','open',0,1803898800,'{"budget":"storefront/checkout","pool":"antigravity/3p-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront/checkout','antigravity/gemini-weekly','open',0,1803898800,'{"budget":"storefront/checkout","pool":"antigravity/gemini-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront/checkout','claude/7d','open',0,1803898800,'{"budget":"storefront/checkout","pool":"claude/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront/checkout','claude/7d-fable','open',0,1803898800,'{"budget":"storefront/checkout","pool":"claude/7d-fable","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront/checkout','codex/7d','open',0,1803898800,'{"budget":"storefront/checkout","pool":"codex/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('storefront/launch','antigravity/3p-weekly','removed',3,1805698800,NULL,3);
INSERT INTO "gate_state" VALUES('storefront/launch','antigravity/gemini-weekly','removed',3,1805698800,NULL,3);
INSERT INTO "gate_state" VALUES('storefront/launch','claude/7d','removed',8,1805698800,NULL,8);
INSERT INTO "gate_state" VALUES('storefront/launch','claude/7d-fable','removed',3,1805698800,NULL,3);
INSERT INTO "gate_state" VALUES('storefront/launch','codex/7d','removed',3,1805698800,NULL,3);
INSERT INTO "gate_state" VALUES('storefront/search','antigravity/3p-weekly','open',2,1805004000,'{"budget":"storefront/search","pool":"antigravity/3p-weekly","state":"open","reasons":[],"reopens":null}',2);
INSERT INTO "gate_state" VALUES('storefront/search','antigravity/gemini-weekly','open',2,1805004000,'{"budget":"storefront/search","pool":"antigravity/gemini-weekly","state":"open","reasons":[],"reopens":null}',2);
INSERT INTO "gate_state" VALUES('storefront/search','claude/7d','open',2,1805004000,'{"budget":"storefront/search","pool":"claude/7d","state":"open","reasons":[],"reopens":null}',2);
INSERT INTO "gate_state" VALUES('storefront/search','claude/7d-fable','open',2,1805004000,'{"budget":"storefront/search","pool":"claude/7d-fable","state":"open","reasons":[],"reopens":null}',2);
INSERT INTO "gate_state" VALUES('storefront/search','codex/7d','open',2,1805004000,'{"budget":"storefront/search","pool":"codex/7d","state":"open","reasons":[],"reopens":null}',2);
INSERT INTO "gate_state" VALUES('unassigned','antigravity/3p-weekly','open',0,1803898800,'{"budget":"unassigned","pool":"antigravity/3p-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('unassigned','antigravity/gemini-weekly','open',0,1803898800,'{"budget":"unassigned","pool":"antigravity/gemini-weekly","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('unassigned','claude/7d','open',0,1803898800,'{"budget":"unassigned","pool":"claude/7d","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('unassigned','claude/7d-fable','open',0,1803898800,'{"budget":"unassigned","pool":"claude/7d-fable","state":"open","reasons":[],"reopens":null}',0);
INSERT INTO "gate_state" VALUES('unassigned','codex/7d','open',0,1803898800,'{"budget":"unassigned","pool":"codex/7d","state":"open","reasons":[],"reopens":null}',0);
CREATE TABLE hold (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, thread TEXT NOT NULL, state TEXT NOT NULL, gone_at INTEGER, hold TEXT NOT NULL) STRICT;
CREATE TABLE notice (id TEXT PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
INSERT INTO "notice" VALUES('ready:release-1',1807542000,'{"id":"ready:release-1","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-10',1807563600,'{"id":"ready:release-10","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-11',1807563600,'{"id":"ready:release-11","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-12',1807563600,'{"id":"ready:release-12","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-13',1807563600,'{"id":"ready:release-13","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-14',1807563600,'{"id":"ready:release-14","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-15',1807563600,'{"id":"ready:release-15","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-16',1807563600,'{"id":"ready:release-16","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-17',1807585200,'{"id":"ready:release-17","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-18',1807585200,'{"id":"ready:release-18","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-19',1807585200,'{"id":"ready:release-19","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-2',1807542000,'{"id":"ready:release-2","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-20',1807585200,'{"id":"ready:release-20","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-21',1807585200,'{"id":"ready:release-21","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-22',1807585200,'{"id":"ready:release-22","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-23',1807585200,'{"id":"ready:release-23","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-24',1807585200,'{"id":"ready:release-24","type":"broam.ready.released","at":"2027-04-13T03:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-3',1807542000,'{"id":"ready:release-3","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-4',1807542000,'{"id":"ready:release-4","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-5',1807542000,'{"id":"ready:release-5","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-6',1807542000,'{"id":"ready:release-6","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-7',1807542000,'{"id":"ready:release-7","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-8',1807542000,'{"id":"ready:release-8","type":"broam.ready.released","at":"2027-04-12T15:00:00Z","launch-id":"launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1","owner":"storefront/other","item":{"kind":"owner"}}',1);
INSERT INTO "notice" VALUES('ready:release-9',1807563600,'{"id":"ready:release-9","type":"broam.ready.released","at":"2027-04-12T21:00:00Z","launch-id":"launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1","owner":"storefront/search","item":{"kind":"owner"}}',1);
CREATE TABLE pending_send (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, message_id TEXT NOT NULL, at INTEGER NOT NULL, budget TEXT NOT NULL, pools TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, message_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE question (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, number INTEGER NOT NULL,
  held_run TEXT, message TEXT NOT NULL, run TEXT, began INTEGER,
  agent TEXT, session TEXT, model TEXT, bound_from INTEGER, state TEXT NOT NULL,
  PRIMARY KEY (workspace, thread)
) STRICT, WITHOUT ROWID;
CREATE TABLE release (
  number INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL, work TEXT NOT NULL,
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL, ended_at INTEGER,
  has_run INTEGER NOT NULL DEFAULT 0, idle_since INTEGER, launch TEXT NOT NULL, launch_number INTEGER NOT NULL, launches INTEGER NOT NULL,
  has_begun INTEGER NOT NULL DEFAULT 0, is_done INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO "release" VALUES(1,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','claude','claude-1','7d',2,1807542000,1807563600,0,1807542000,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(2,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','claude','claude-1','7d-fable',2,1807542000,1807563600,0,1807542000,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(3,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','codex','codex-1','7d',2,1807542000,1807563600,0,1807542000,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(4,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','antigravity','antigravity-8e43ca3770','gemini-weekly',2,1807542000,1807563600,0,1807542000,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(5,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','claude','claude-1','7d',2,1807542000,1807563600,0,1807542000,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(6,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','claude','claude-1','7d-fable',2,1807542000,1807563600,0,1807542000,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(7,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','codex','codex-1','7d',2,1807542000,1807563600,0,1807542000,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(8,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','antigravity','antigravity-8e43ca3770','gemini-weekly',2,1807542000,1807563600,0,1807542000,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(9,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','claude','claude-1','7d',2,1807563600,1807585200,0,1807563600,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(10,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','claude','claude-1','7d',2,1807563600,1807585200,0,1807563600,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(11,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','claude','claude-1','7d-fable',2,1807563600,1807585200,0,1807563600,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(12,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','claude','claude-1','7d-fable',2,1807563600,1807585200,0,1807563600,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(13,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','codex','codex-1','7d',2,1807563600,1807585200,0,1807563600,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(14,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','codex','codex-1','7d',2,1807563600,1807585200,0,1807563600,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(15,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','antigravity','antigravity-8e43ca3770','gemini-weekly',2,1807563600,1807585200,0,1807563600,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(16,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','antigravity','antigravity-8e43ca3770','gemini-weekly',2,1807563600,1807585200,0,1807563600,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(17,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','claude','claude-1','7d',2,1807585200,NULL,0,1807585200,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(18,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','claude','claude-1','7d',2,1807585200,NULL,0,1807585200,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(19,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','claude','claude-1','7d-fable',2,1807585200,NULL,0,1807585200,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(20,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','claude','claude-1','7d-fable',2,1807585200,NULL,0,1807585200,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(21,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','codex','codex-1','7d',2,1807585200,NULL,0,1807585200,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(22,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','codex','codex-1','7d',2,1807585200,NULL,0,1807585200,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
INSERT INTO "release" VALUES(23,'ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942','{"kind":"owner","owner":"storefront/search"}','antigravity','antigravity-8e43ca3770','gemini-weekly',2,1807585200,NULL,0,1807585200,'launch-ready-43fd1568-d2fb-44d9-811a-9d5f1bdb5942-1',1,1,0,0);
INSERT INTO "release" VALUES(24,'ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3','{"kind":"owner","owner":"storefront/other"}','antigravity','antigravity-8e43ca3770','gemini-weekly',2,1807585200,NULL,0,1807585200,'launch-ready-078ce31b-abf0-4ff5-90f3-4618ed7beeb3-1',1,1,0,0);
CREATE TABLE run_span (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, run TEXT NOT NULL,
  provider TEXT, model TEXT, origin TEXT, kind TEXT NOT NULL DEFAULT 'ordinary',
  need_number INTEGER, need_admitted_at INTEGER, refused_at INTEGER,
  began_at INTEGER NOT NULL, ended_at INTEGER,
  began_ms INTEGER NOT NULL, ended_ms INTEGER,
  PRIMARY KEY (workspace, thread, run)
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
INSERT INTO "start" VALUES('start-f2f4446811d62038a5ac9b231c74e79c','5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','waits-path','storefront/brand-new',1,NULL,'accessibility','[{"instance":"claudeAgent","model":"claude-opus-5-6"},{"instance":"codex","model":"gpt-6.2-sol"}]',NULL,NULL,0,NULL,'nightly','waiting',1807585200,1807585200,NULL,NULL,NULL,NULL,NULL,NULL,'{}','{}',NULL,NULL,NULL,NULL,NULL,0);
INSERT INTO "start" VALUES('start-cf68168dce565638824d22b6f42f0eb0','5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','waits-nowhere','gizmo',1,'docs','accessibility','[{"instance":"claudeAgent","model":"claude-opus-5-6"},{"instance":"codex","model":"gpt-6.2-sol"}]',NULL,NULL,0,NULL,'nightly','waiting',1807585200,1807585200,NULL,NULL,NULL,NULL,NULL,NULL,'{}','{}',NULL,NULL,NULL,NULL,NULL,0);
INSERT INTO "start" VALUES('start-17fbb179857ec4d4bb30e1a42e90c4b2','5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','waits-unassigned','unassigned',1,NULL,'accessibility','[{"instance":"claudeAgent","model":"claude-opus-5-6"},{"instance":"codex","model":"gpt-6.2-sol"}]',NULL,NULL,0,NULL,NULL,'waiting',1807585200,1807585200,NULL,NULL,NULL,NULL,NULL,NULL,'{}','{}',NULL,NULL,NULL,NULL,NULL,0);
INSERT INTO "start" VALUES('start-9391085d2978aa4c6acc900b7051a16d','5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','waits-unnamed','storefront',0,'shop','accessibility','[{"instance":"claudeAgent","model":"claude-opus-5-6"},{"instance":"codex","model":"gpt-6.2-sol"}]',NULL,NULL,0,NULL,NULL,'waiting',1807585200,1807585200,NULL,NULL,NULL,NULL,NULL,NULL,'{}','{}',NULL,NULL,NULL,NULL,NULL,0);
INSERT INTO "start" VALUES('start-c4bb2833e04818508b4360bf63368d7e','5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','waits-thread','guides',1,NULL,'accessibility','[{"instance":"claudeAgent","model":"claude-opus-5-6"},{"instance":"codex","model":"gpt-6.2-sol"}]',NULL,'docs-1',1,NULL,NULL,'waiting',1807585200,1807585200,NULL,NULL,NULL,NULL,NULL,NULL,'{}','{}',NULL,NULL,NULL,NULL,NULL,0);
INSERT INTO "start" VALUES('start-46373676728ae25ed3852024ca125e8a','5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','goes-delegated','storefront/search',1,NULL,'building','[{"instance":"claudeAgent","model":"claude-fable-5-1"}]',NULL,'search-1',1,NULL,NULL,'admitted',1807585200,1807585200,1807585200,'claudeAgent','claude-fable-5-1',NULL,NULL,NULL,'{"claude/7d":0.5,"claude/7d-fable":0.5}','{"claude/7d":"release-17","claude/7d-fable":"release-19"}',NULL,NULL,NULL,NULL,NULL,0);
INSERT INTO "start" VALUES('start-6609dd635d2cdb5ef5dfeba0ee65edc8','5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','goes-workflow','guides',1,NULL,'building','[{"instance":"codex","model":"gpt-6.2-sol"}]',NULL,NULL,0,NULL,NULL,'admitted',1807585200,1807585200,1807585200,'codex','gpt-6.2-sol','broam-6609dd635d2cdb5ef5dfeba0ee65edc8','broam-6609dd635d2cdb5ef5dfeba0ee65edc8-command','broam-6609dd635d2cdb5ef5dfeba0ee65edc8-message','{"codex/7d":0.5}','{}',NULL,NULL,NULL,NULL,NULL,0);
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
CREATE TABLE workspace_driver (
  workspace TEXT NOT NULL, instance TEXT NOT NULL, provider TEXT NOT NULL,
  PRIMARY KEY (workspace, instance)
) STRICT, WITHOUT ROWID;
INSERT INTO "workspace_driver" VALUES('5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','antigravity','antigravity');
INSERT INTO "workspace_driver" VALUES('5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','claudeAgent','claude');
INSERT INTO "workspace_driver" VALUES('5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','claudeAgent_off','claude');
INSERT INTO "workspace_driver" VALUES('5cb869ee-68ac-4cce-ac8f-6f6002fa4b8d','codex','codex');
INSERT INTO "sqlite_sequence" VALUES('release',24);
CREATE UNIQUE INDEX claim_of_run ON claim (workspace, thread, coalesce(run, ''));
CREATE INDEX hold_of_thread ON hold (workspace, thread);
CREATE INDEX hold_there ON hold (state) WHERE state <> 'gone';
CREATE INDEX release_of_item ON release (item, number);
CREATE INDEX run_span_of_thread ON run_span (workspace, thread, began_at);
CREATE INDEX start_delegated_seen ON start (workspace, thread_id) WHERE delegated = 1 AND thread_id IS NOT NULL;
CREATE INDEX start_delegated_unmatched ON start (workspace, for_thread, request_id) WHERE delegated = 1 AND status = 'admitted' AND thread_id IS NULL;
CREATE INDEX start_of_launch ON start (launch_id) WHERE launch_id IS NOT NULL;
CREATE INDEX start_of_message ON start (workspace, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX start_of_thread ON start (workspace, thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX start_reserved ON start (admitted_at) WHERE status = 'admitted' AND reserved <> '{}';
CREATE INDEX start_waiting ON start (created_at) WHERE status = 'waiting';
CREATE INDEX start_waiting_active ON start (last_asked_at, created_at) WHERE status = 'waiting';
COMMIT;
PRAGMA application_id = 1114795348;
PRAGMA user_version = 2;
