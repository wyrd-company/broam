-- Broam 0.1.3's broam.db, which that version wrote: a morning of a week with a budget and limits by type of work. The session at its T3 Code server is left out. A record of what was released: nothing changes it.
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE account (provider TEXT PRIMARY KEY, id TEXT NOT NULL, since INTEGER NOT NULL) STRICT;
INSERT INTO "account" VALUES('claude','claude-1',1803895200);
INSERT INTO "account" VALUES('codex','codex-1',1803895200);
CREATE TABLE borrower (pool TEXT PRIMARY KEY, borrower TEXT NOT NULL) STRICT;
CREATE TABLE change (id TEXT PRIMARY KEY, action TEXT NOT NULL, at INTEGER NOT NULL, issuer TEXT, subject TEXT, name TEXT, sets_limit INTEGER NOT NULL, revises INTEGER NOT NULL, answer TEXT NOT NULL, replaced TEXT, kept_until INTEGER NOT NULL, undone_by TEXT) STRICT;
INSERT INTO "change" VALUES('bce075f5-b242-402a-8b6d-7d91b0c5d310','budget.add',1803895200,'https://id.example.com','248289761001','Ana Lee',1,1,'{"undo-until":"2027-03-01T10:10:00Z","budget":"storefront","division":{"revision":2,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":0,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true},{"id":"codex/7d","provider":"codex","name":"Codex","window":"7d","used":3,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":3,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":50,"least":0,"most":90,"share-beside-epics":50,"lends":true,"covers":[{"kind":"project","workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":40,"least":null,"most":null,"share-beside-epics":40,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":50,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":50,"left":10},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":50,"left":10}]},"caps":[]}}',NULL,1803895800,NULL);
INSERT INTO "change" VALUES('1aa6f226-a914-4ff1-a124-8fcc0fd1000e','shares.save',1803895200,'https://id.example.com','248289761001','Ana Lee',1,1,'{"undo-until":"2027-03-01T10:10:00Z","division":{"revision":3,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":0,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true},{"id":"codex/7d","provider":"codex","name":"Codex","window":"7d","used":3,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":3,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":50,"least":0,"most":90,"share-beside-epics":50,"lends":true,"covers":[{"kind":"project","workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":70,"differs":true,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":70,"used":0,"line":0.4,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":40,"least":null,"most":null,"share-beside-epics":40,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":20,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":20,"used":0,"line":0.1,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":50,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":50,"left":10},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":30,"left":10}]},"caps":[]}}',NULL,1803895800,NULL);
INSERT INTO "change" VALUES('bdb0be80-d29f-4627-ba17-e67aab0b58d9','shares.save',1803895200,'https://id.example.com','248289761001','Ana Lee',1,1,'{"undo-until":"2027-03-01T10:10:00Z","division":{"revision":4,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":0,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true},{"id":"codex/7d","provider":"codex","name":"Codex","window":"7d","used":3,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":3,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":50,"least":0,"most":90,"share-beside-epics":50,"lends":true,"covers":[{"kind":"project","workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":70,"differs":true,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":70,"used":0,"line":0.4,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":40,"least":null,"most":null,"share-beside-epics":40,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":20,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":20,"used":0,"line":0.1,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":50,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":50,"left":10},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":30,"left":10}]},"caps":[{"work-type":"dependency-updates","share":10,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]}]}}',NULL,1803895800,NULL);
INSERT INTO "change" VALUES('3db15c2e-bbe2-474c-8516-e698347f3506','shares.save',1803895200,'https://id.example.com','248289761001','Ana Lee',1,1,'{"undo-until":"2027-03-01T10:10:00Z","division":{"revision":5,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":0,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true},{"id":"codex/7d","provider":"codex","name":"Codex","window":"7d","used":3,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":3,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":50,"least":0,"most":90,"share-beside-epics":50,"lends":true,"covers":[{"kind":"project","workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":70,"differs":true,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":70,"used":0,"line":0.4,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":40,"least":null,"most":null,"share-beside-epics":40,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":20,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":20,"used":0,"line":0.1,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":50,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":50,"left":10},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":30,"left":10}]},"caps":[{"work-type":"dependency-updates","share":10,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"review","share":100,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":15,"differs":true,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":100,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]}]}}',NULL,1803895800,NULL);
INSERT INTO "change" VALUES('9ee98959-e209-44b7-839a-0150c7ff3052','shares.save',1803895200,'https://id.example.com','248289761001','Ana Lee',1,1,'{"undo-until":"2027-03-01T10:10:00Z","division":{"revision":6,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":0,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true},{"id":"codex/7d","provider":"codex","name":"Codex","window":"7d","used":3,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":3,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":50,"least":0,"most":90,"share-beside-epics":50,"lends":true,"covers":[{"kind":"project","workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":70,"differs":true,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":70,"used":0,"line":0.4,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":40,"least":null,"most":null,"share-beside-epics":40,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":20,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":20,"used":0,"line":0.1,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":50,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":50,"left":10},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":30,"left":10}]},"caps":[{"work-type":"dependency-updates","share":10,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"review","share":100,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":15,"differs":true,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":100,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"orchestration","share":0,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":0,"differs":false,"least":0,"most":100,"used":0,"state":"closed","reopens":{"at":"2027-03-08T09:00:00Z","about":false}},{"pool":"codex/7d","share":0,"differs":false,"least":0,"most":100,"used":0,"state":"closed","reopens":{"at":"2027-03-08T09:00:00Z","about":false}}]}]}}',NULL,1803895800,NULL);
INSERT INTO "change" VALUES('7463fbe3-3717-4a81-928b-0fb05eb0212d','shares.save',1803895200,'https://id.example.com','248289761001','Ana Lee',1,1,'{"undo-until":"2027-03-01T10:10:00Z","division":{"revision":7,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":0,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true},{"id":"codex/7d","provider":"codex","name":"Codex","window":"7d","used":3,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":3,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":50,"least":0,"most":90,"share-beside-epics":50,"lends":true,"covers":[{"kind":"project","workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":70,"differs":true,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":70,"used":0,"line":0.4,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":40,"least":null,"most":null,"share-beside-epics":40,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":20,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":20,"used":0,"line":0.1,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":50,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":50,"left":10},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":30,"left":10}]},"caps":[{"work-type":"dependency-updates","share":10,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"review","share":100,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":15,"differs":true,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":100,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"orchestration","share":0,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":0,"differs":false,"least":0,"most":100,"used":0,"state":"closed","reopens":{"at":"2027-03-08T09:00:00Z","about":false}},{"pool":"codex/7d","share":0,"differs":false,"least":0,"most":100,"used":0,"state":"closed","reopens":{"at":"2027-03-08T09:00:00Z","about":false}}]},{"work-type":"building","share":60,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":60,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":60,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]}]}}',NULL,1803895800,NULL);
INSERT INTO "change" VALUES('a9ebe4c5-1fff-4e40-84df-6a2ef326832c','shares.save',1803895200,'https://id.example.com','248289761001','Ana Lee',1,1,'{"undo-until":"2027-03-01T10:10:00Z","division":{"revision":8,"pools":[{"id":"claude/7d","provider":"claude","name":"Claude","window":"7d","used":0,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":0,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true},{"id":"codex/7d","provider":"codex","name":"Codex","window":"7d","used":3,"estimated":false,"read-at":"2027-03-01T09:59:00Z","began-at":"2027-03-01T09:00:00Z","resets-at":"2027-03-08T09:00:00Z","even-pace":0.5,"forecast":null,"above-reserve":null,"reaches-reserve-at":null,"outside":0,"before-measuring":3,"not-divided":0,"short":[],"promotion":null,"is-new":false,"has-models":true}],"other-windows":[],"budgets":[{"id":"storefront","name":"Storefront","product":null,"share":50,"least":0,"most":90,"share-beside-epics":50,"lends":true,"covers":[{"kind":"project","workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","project":"shop"}],"estimate":null,"pools":[{"pool":"claude/7d","share":50,"differs":false,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":50,"used":0,"line":0.3,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":70,"differs":true,"least":0,"most":90,"used":0,"forecast":null,"own":{"share":70,"used":0,"line":0.4,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]},{"id":"unassigned","name":"Unassigned","product":null,"share":40,"least":null,"most":null,"share-beside-epics":40,"lends":true,"covers":[],"estimate":null,"pools":[{"pool":"claude/7d","share":40,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":40,"used":0,"line":0.2,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}},{"pool":"codex/7d","share":20,"differs":false,"least":null,"most":null,"used":0,"forecast":null,"own":{"share":20,"used":0,"line":0.1,"forecast":null,"leaves":null,"state":"open","reasons":[],"reopens":null,"runs-out-at":null,"loan":null,"lent":0,"back-from-reserve":0}}]}],"reserve":{"share":10,"least":0,"most":50,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":50,"left":10},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":30,"left":10}]},"caps":[{"work-type":"dependency-updates","share":10,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":10,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"review","share":100,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":15,"differs":true,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":100,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"orchestration","share":0,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":0,"differs":false,"least":0,"most":100,"used":0,"state":"closed","reopens":{"at":"2027-03-08T09:00:00Z","about":false}},{"pool":"codex/7d","share":0,"differs":false,"least":0,"most":100,"used":0,"state":"closed","reopens":{"at":"2027-03-08T09:00:00Z","about":false}}]},{"work-type":"building","share":60,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":60,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":60,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]},{"work-type":"accessibility","share":30,"least":0,"most":100,"pools":[{"pool":"claude/7d","share":30,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null},{"pool":"codex/7d","share":30,"differs":false,"least":0,"most":100,"used":0,"state":"open","reopens":null}]}]}}',NULL,1803895800,NULL);
CREATE TABLE client_key (
  client TEXT NOT NULL, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  since INTEGER NOT NULL, since_number INTEGER NOT NULL, until INTEGER, until_number INTEGER
) STRICT;
INSERT INTO "client_key" VALUES('agents/build-box','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32',1803891600,1,NULL,NULL);
CREATE TABLE counted (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  period_start INTEGER NOT NULL, measured_from INTEGER NOT NULL, used REAL NOT NULL, loans REAL NOT NULL, lent TEXT NOT NULL,
  PRIMARY KEY (provider, account, window, interval)
) STRICT, WITHOUT ROWID;
CREATE TABLE finish (change TEXT PRIMARY KEY REFERENCES change DEFERRABLE INITIALLY DEFERRED, epic TEXT NOT NULL, name TEXT NOT NULL, returned TEXT, is_dismissed INTEGER NOT NULL, workspace TEXT, thread TEXT, report TEXT) STRICT;
CREATE TABLE held_reset (provider TEXT NOT NULL, expires_at INTEGER, count INTEGER NOT NULL) STRICT;
CREATE TABLE interval (start INTEGER PRIMARY KEY) STRICT;
INSERT INTO "interval" VALUES(1803891600);
INSERT INTO "interval" VALUES(1803891900);
INSERT INTO "interval" VALUES(1803892200);
INSERT INTO "interval" VALUES(1803892500);
INSERT INTO "interval" VALUES(1803892800);
INSERT INTO "interval" VALUES(1803893100);
INSERT INTO "interval" VALUES(1803893400);
INSERT INTO "interval" VALUES(1803893700);
INSERT INTO "interval" VALUES(1803894000);
INSERT INTO "interval" VALUES(1803894300);
INSERT INTO "interval" VALUES(1803894600);
INSERT INTO "interval" VALUES(1803894900);
INSERT INTO "interval" VALUES(1803895200);
INSERT INTO "interval" VALUES(1803895500);
INSERT INTO "interval" VALUES(1803895800);
INSERT INTO "interval" VALUES(1803896100);
INSERT INTO "interval" VALUES(1803896400);
INSERT INTO "interval" VALUES(1803896700);
INSERT INTO "interval" VALUES(1803897000);
INSERT INTO "interval" VALUES(1803897300);
INSERT INTO "interval" VALUES(1803897600);
INSERT INTO "interval" VALUES(1803897900);
INSERT INTO "interval" VALUES(1803898200);
INSERT INTO "interval" VALUES(1803898500);
INSERT INTO "interval" VALUES(1803898800);
INSERT INTO "interval" VALUES(1803899100);
INSERT INTO "interval" VALUES(1803899400);
INSERT INTO "interval" VALUES(1803899700);
INSERT INTO "interval" VALUES(1803900000);
INSERT INTO "interval" VALUES(1803900300);
INSERT INTO "interval" VALUES(1803900600);
INSERT INTO "interval" VALUES(1803900900);
INSERT INTO "interval" VALUES(1803901200);
INSERT INTO "interval" VALUES(1803901500);
INSERT INTO "interval" VALUES(1803901800);
INSERT INTO "interval" VALUES(1803902100);
INSERT INTO "interval" VALUES(1803902400);
INSERT INTO "interval" VALUES(1803902700);
INSERT INTO "interval" VALUES(1803903000);
INSERT INTO "interval" VALUES(1803903300);
INSERT INTO "interval" VALUES(1803903600);
INSERT INTO "interval" VALUES(1803903900);
INSERT INTO "interval" VALUES(1803904200);
INSERT INTO "interval" VALUES(1803904500);
INSERT INTO "interval" VALUES(1803904800);
INSERT INTO "interval" VALUES(1803905100);
INSERT INTO "interval" VALUES(1803905400);
INSERT INTO "interval" VALUES(1803905700);
INSERT INTO "interval" VALUES(1803906000);
INSERT INTO "interval" VALUES(1803906300);
INSERT INTO "interval" VALUES(1803906600);
INSERT INTO "interval" VALUES(1803906900);
INSERT INTO "interval" VALUES(1803907200);
INSERT INTO "interval" VALUES(1803907500);
INSERT INTO "interval" VALUES(1803907800);
INSERT INTO "interval" VALUES(1803908100);
INSERT INTO "interval" VALUES(1803908400);
INSERT INTO "interval" VALUES(1803908700);
INSERT INTO "interval" VALUES(1803909000);
INSERT INTO "interval" VALUES(1803909300);
INSERT INTO "interval" VALUES(1803909600);
INSERT INTO "interval" VALUES(1803909900);
INSERT INTO "interval" VALUES(1803910200);
INSERT INTO "interval" VALUES(1803910500);
INSERT INTO "interval" VALUES(1803910800);
INSERT INTO "interval" VALUES(1803911100);
INSERT INTO "interval" VALUES(1803911400);
INSERT INTO "interval" VALUES(1803911700);
INSERT INTO "interval" VALUES(1803912000);
INSERT INTO "interval" VALUES(1803912300);
INSERT INTO "interval" VALUES(1803912600);
INSERT INTO "interval" VALUES(1803912900);
INSERT INTO "interval" VALUES(1803913200);
INSERT INTO "interval" VALUES(1803913500);
INSERT INTO "interval" VALUES(1803913800);
INSERT INTO "interval" VALUES(1803914100);
INSERT INTO "interval" VALUES(1803914400);
INSERT INTO "interval" VALUES(1803914700);
INSERT INTO "interval" VALUES(1803915000);
INSERT INTO "interval" VALUES(1803915300);
INSERT INTO "interval" VALUES(1803915600);
INSERT INTO "interval" VALUES(1803915900);
INSERT INTO "interval" VALUES(1803916200);
INSERT INTO "interval" VALUES(1803916500);
INSERT INTO "interval" VALUES(1803916800);
INSERT INTO "interval" VALUES(1803917100);
INSERT INTO "interval" VALUES(1803917400);
INSERT INTO "interval" VALUES(1803917700);
INSERT INTO "interval" VALUES(1803918000);
INSERT INTO "interval" VALUES(1803918300);
INSERT INTO "interval" VALUES(1803918600);
INSERT INTO "interval" VALUES(1803918900);
INSERT INTO "interval" VALUES(1803919200);
INSERT INTO "interval" VALUES(1803919500);
INSERT INTO "interval" VALUES(1803919800);
INSERT INTO "interval" VALUES(1803920100);
CREATE TABLE joining (
  number INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE, name TEXT NOT NULL, address TEXT NOT NULL, session TEXT NOT NULL, clients TEXT NOT NULL
) STRICT;
INSERT INTO "joining" VALUES(1,'e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','120d7ddbc0be11fa0d2257888db0256b9884315ab7cfe651337bb6ed982729ce','build-box','http://127.0.0.1:42993','{}','["agents/build-box"]');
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
INSERT INTO "label_event" VALUES(2,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','bumps',NULL,'{"project":"docs","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(3,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','baf55a2b-8d2d-4e6a-a819-75aaba9f02b9',NULL,'{"project":"shop","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(4,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','checks',NULL,'{"project":"docs","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(5,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','c837e894-2b69-47ad-9580-527b41f1da27',NULL,'{"project":"shop","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(6,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','builds',NULL,'{"project":"shop","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(7,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','6449bb26-a8f1-44c5-a90c-81736ea4649c',NULL,'{"project":"shop","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(8,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','steers',NULL,'{"project":"shop","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(9,1803895200,'placed','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','eadab952-e9c4-42fc-be97-47e753cc8150',NULL,'{"project":"shop","parent":null,"group":null}',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(10,1803895200,'covered',NULL,NULL,'["project","e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","shop"]','storefront',1,'bce075f5-b242-402a-8b6d-7d91b0c5d310',NULL,NULL,NULL);
INSERT INTO "label_event" VALUES(11,1803895200,'said','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','bumps','work-type','dependency-updates',NULL,NULL,'{"workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32"}',NULL,NULL);
INSERT INTO "label_event" VALUES(12,1803895200,'said','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','checks','work-type','review',NULL,NULL,'{"workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32"}',NULL,NULL);
INSERT INTO "label_event" VALUES(13,1803895200,'said','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','builds','work-type','building',NULL,NULL,'{"workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32"}',NULL,NULL);
INSERT INTO "label_event" VALUES(14,1803895200,'said','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','steers','work-type','orchestration',NULL,NULL,'{"workspace":"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32"}',NULL,NULL);
CREATE TABLE measured_model (hour INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, requests INTEGER NOT NULL, unpriced_tokens REAL NOT NULL, PRIMARY KEY (hour, provider, model)) STRICT, WITHOUT ROWID;
INSERT INTO "measured_model" VALUES(1803895200,'claude','claude-opus-5-6',36,0.0);
INSERT INTO "measured_model" VALUES(1803898800,'claude','claude-opus-5-6',36,0.0);
INSERT INTO "measured_model" VALUES(1803902400,'claude','claude-opus-5-6',36,0.0);
INSERT INTO "measured_model" VALUES(1803906000,'claude','claude-opus-5-6',36,0.0);
INSERT INTO "measured_model" VALUES(1803909600,'claude','claude-opus-5-6',36,0.0);
INSERT INTO "measured_model" VALUES(1803913200,'claude','claude-opus-5-6',36,0.0);
INSERT INTO "measured_model" VALUES(1803916800,'claude','claude-opus-5-6',36,0.0);
CREATE TABLE measured_session (workspace TEXT NOT NULL, client TEXT NOT NULL, session TEXT NOT NULL, latest INTEGER NOT NULL, PRIMARY KEY (workspace, client, session)) STRICT, WITHOUT ROWID;
INSERT INTO "measured_session" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001',1803920100);
INSERT INTO "measured_session" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd',1803920100);
INSERT INTO "measured_session" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb',1803920100);
CREATE TABLE narrowed (pool TEXT PRIMARY KEY, narrowed TEXT NOT NULL) STRICT;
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
CREATE TABLE paid (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, interval INTEGER NOT NULL,
  client TEXT, session TEXT, model TEXT, budget TEXT NOT NULL, kind TEXT NOT NULL, allowance TEXT, percent REAL NOT NULL
) STRICT;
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
CREATE TABLE project (workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (workspace, id)) STRICT;
INSERT INTO "project" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','shop','shop');
INSERT INTO "project" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','docs','docs');
CREATE TABLE reading (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, at INTEGER NOT NULL,
  used REAL NOT NULL, resets_at INTEGER, kept INTEGER NOT NULL, known INTEGER NOT NULL,
  PRIMARY KEY (provider, account, window, at)
) STRICT, WITHOUT ROWID;
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803891840,0.0,1804496400,1,1803891899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803892140,0.0,1804496400,1,1803892199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803892440,0.0,1804496400,1,1803892499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803892740,0.0,1804496400,1,1803892799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803893040,0.0,1804496400,1,1803893099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803893340,0.0,1804496400,1,1803893399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803893640,0.0,1804496400,1,1803893699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803893940,0.0,1804496400,1,1803893999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803894240,0.0,1804496400,1,1803894299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803894540,0.0,1804496400,1,1803894599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803894840,0.0,1804496400,1,1803894899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803895140,0.0,1804496400,1,1803895199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803895440,0.0,1804496400,1,1803895499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803895740,0.0,1804496400,1,1803895799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803896040,0.0,1804496400,1,1803896099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803896340,1.0,1804496400,1,1803896399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803896640,1.0,1804496400,1,1803896699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803896940,1.0,1804496400,1,1803896999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803897240,2.0,1804496400,1,1803897299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803897540,2.0,1804496400,1,1803897599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803897840,2.0,1804496400,1,1803897899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803898140,3.0,1804496400,1,1803898199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803898440,3.0,1804496400,1,1803898499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803898740,3.0,1804496400,1,1803898799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803899040,3.0,1804496400,1,1803899099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803899340,4.0,1804496400,1,1803899399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803899640,4.0,1804496400,1,1803899699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803899940,4.0,1804496400,1,1803899999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803900240,5.0,1804496400,1,1803900299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803900540,5.0,1804496400,1,1803900599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803900840,5.0,1804496400,1,1803900899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803901140,6.0,1804496400,1,1803901199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803901440,6.0,1804496400,1,1803901499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803901740,6.0,1804496400,1,1803901799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803902040,6.0,1804496400,1,1803902099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803902340,7.0,1804496400,1,1803902399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803902640,7.0,1804496400,1,1803902699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803902940,7.0,1804496400,1,1803902999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803903240,8.0,1804496400,1,1803903299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803903540,8.0,1804496400,1,1803903599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803903840,8.0,1804496400,1,1803903899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803904140,9.0,1804496400,1,1803904199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803904440,9.0,1804496400,1,1803904499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803904740,9.0,1804496400,1,1803904799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803905040,9.0,1804496400,1,1803905099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803905340,10.0,1804496400,1,1803905399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803905640,10.0,1804496400,1,1803905699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803905940,10.0,1804496400,1,1803905999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803906240,11.0,1804496400,1,1803906299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803906540,11.0,1804496400,1,1803906599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803906840,11.0,1804496400,1,1803906899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803907140,12.0,1804496400,1,1803907199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803907440,12.0,1804496400,1,1803907499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803907740,12.0,1804496400,1,1803907799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803908040,12.0,1804496400,1,1803908099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803908340,13.0,1804496400,1,1803908399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803908640,13.0,1804496400,1,1803908699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803908940,13.0,1804496400,1,1803908999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803909240,14.0,1804496400,1,1803909299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803909540,14.0,1804496400,1,1803909599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803909840,14.0,1804496400,1,1803909899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803910140,15.0,1804496400,1,1803910199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803910440,15.0,1804496400,1,1803910499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803910740,15.0,1804496400,1,1803910799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803911040,15.0,1804496400,1,1803911099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803911340,16.0,1804496400,1,1803911399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803911640,16.0,1804496400,1,1803911699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803911940,16.0,1804496400,1,1803911999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803912240,17.0,1804496400,1,1803912299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803912540,17.0,1804496400,1,1803912599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803912840,17.0,1804496400,1,1803912899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803913140,18.0,1804496400,1,1803913199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803913440,18.0,1804496400,1,1803913499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803913740,18.0,1804496400,1,1803913799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803914040,18.0,1804496400,1,1803914099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803914340,19.0,1804496400,1,1803914399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803914640,19.0,1804496400,1,1803914699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803914940,19.0,1804496400,1,1803914999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803915240,20.0,1804496400,1,1803915299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803915540,20.0,1804496400,1,1803915599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803915840,20.0,1804496400,1,1803915899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803916140,21.0,1804496400,1,1803916199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803916440,21.0,1804496400,1,1803916499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803916740,21.0,1804496400,1,1803916799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803917040,21.0,1804496400,1,1803917099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803917340,22.0,1804496400,1,1803917399);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803917640,22.0,1804496400,1,1803917699);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803917940,22.0,1804496400,1,1803917999);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803918240,23.0,1804496400,1,1803918299);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803918540,23.0,1804496400,1,1803918599);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803918840,23.0,1804496400,1,1803918899);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803919140,24.0,1804496400,1,1803919199);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803919440,24.0,1804496400,1,1803919499);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803919740,24.0,1804496400,1,1803919799);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803920040,24.0,1804496400,1,1803920099);
INSERT INTO "reading" VALUES('claude','claude-1','7d',1803920340,25.0,1804496400,1,1803920399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803891840,3.0,1804496400,1,1803891899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803892140,3.0,1804496400,1,1803892199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803892440,3.0,1804496400,1,1803892499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803892740,3.0,1804496400,1,1803892799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803893040,3.0,1804496400,1,1803893099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803893340,3.0,1804496400,1,1803893399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803893640,3.0,1804496400,1,1803893699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803893940,3.0,1804496400,1,1803893999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803894240,3.0,1804496400,1,1803894299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803894540,3.0,1804496400,1,1803894599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803894840,3.0,1804496400,1,1803894899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803895140,3.0,1804496400,1,1803895199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803895440,3.0,1804496400,1,1803895499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803895740,3.0,1804496400,1,1803895799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803896040,3.0,1804496400,1,1803896099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803896340,3.0,1804496400,1,1803896399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803896640,3.0,1804496400,1,1803896699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803896940,3.0,1804496400,1,1803896999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803897240,3.0,1804496400,1,1803897299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803897540,3.0,1804496400,1,1803897599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803897840,3.0,1804496400,1,1803897899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803898140,3.0,1804496400,1,1803898199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803898440,3.0,1804496400,1,1803898499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803898740,3.0,1804496400,1,1803898799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803899040,3.0,1804496400,1,1803899099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803899340,3.0,1804496400,1,1803899399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803899640,3.0,1804496400,1,1803899699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803899940,3.0,1804496400,1,1803899999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803900240,3.0,1804496400,1,1803900299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803900540,3.0,1804496400,1,1803900599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803900840,3.0,1804496400,1,1803900899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803901140,3.0,1804496400,1,1803901199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803901440,3.0,1804496400,1,1803901499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803901740,3.0,1804496400,1,1803901799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803902040,3.0,1804496400,1,1803902099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803902340,3.0,1804496400,1,1803902399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803902640,3.0,1804496400,1,1803902699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803902940,3.0,1804496400,1,1803902999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803903240,3.0,1804496400,1,1803903299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803903540,3.0,1804496400,1,1803903599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803903840,3.0,1804496400,1,1803903899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803904140,3.0,1804496400,1,1803904199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803904440,3.0,1804496400,1,1803904499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803904740,3.0,1804496400,1,1803904799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803905040,3.0,1804496400,1,1803905099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803905340,3.0,1804496400,1,1803905399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803905640,3.0,1804496400,1,1803905699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803905940,3.0,1804496400,1,1803905999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803906240,3.0,1804496400,1,1803906299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803906540,3.0,1804496400,1,1803906599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803906840,3.0,1804496400,1,1803906899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803907140,3.0,1804496400,1,1803907199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803907440,3.0,1804496400,1,1803907499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803907740,3.0,1804496400,1,1803907799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803908040,3.0,1804496400,1,1803908099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803908340,3.0,1804496400,1,1803908399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803908640,3.0,1804496400,1,1803908699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803908940,3.0,1804496400,1,1803908999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803909240,3.0,1804496400,1,1803909299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803909540,3.0,1804496400,1,1803909599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803909840,3.0,1804496400,1,1803909899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803910140,3.0,1804496400,1,1803910199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803910440,3.0,1804496400,1,1803910499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803910740,3.0,1804496400,1,1803910799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803911040,3.0,1804496400,1,1803911099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803911340,3.0,1804496400,1,1803911399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803911640,3.0,1804496400,1,1803911699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803911940,3.0,1804496400,1,1803911999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803912240,3.0,1804496400,1,1803912299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803912540,3.0,1804496400,1,1803912599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803912840,3.0,1804496400,1,1803912899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803913140,3.0,1804496400,1,1803913199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803913440,3.0,1804496400,1,1803913499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803913740,3.0,1804496400,1,1803913799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803914040,3.0,1804496400,1,1803914099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803914340,3.0,1804496400,1,1803914399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803914640,3.0,1804496400,1,1803914699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803914940,3.0,1804496400,1,1803914999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803915240,3.0,1804496400,1,1803915299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803915540,3.0,1804496400,1,1803915599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803915840,3.0,1804496400,1,1803915899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803916140,3.0,1804496400,1,1803916199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803916440,3.0,1804496400,1,1803916499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803916740,3.0,1804496400,1,1803916799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803917040,3.0,1804496400,1,1803917099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803917340,3.0,1804496400,1,1803917399);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803917640,3.0,1804496400,1,1803917699);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803917940,3.0,1804496400,1,1803917999);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803918240,3.0,1804496400,1,1803918299);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803918540,3.0,1804496400,1,1803918599);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803918840,3.0,1804496400,1,1803918899);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803919140,3.0,1804496400,1,1803919199);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803919440,3.0,1804496400,1,1803919499);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803919740,3.0,1804496400,1,1803919799);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803920040,3.0,1804496400,1,1803920099);
INSERT INTO "reading" VALUES('codex','codex-1','7d',1803920340,3.0,1804496400,1,1803920399);
CREATE TABLE recorded (number INTEGER PRIMARY KEY, name TEXT NOT NULL, value TEXT, at INTEGER NOT NULL) STRICT;
CREATE TABLE removed_charge (
  change TEXT NOT NULL REFERENCES workspace_removal ON DELETE CASCADE,
  interval INTEGER NOT NULL, client TEXT NOT NULL, session TEXT NOT NULL,
  workspace TEXT NOT NULL, thread TEXT, owner TEXT, work_type TEXT, operator TEXT,
  PRIMARY KEY (change, interval, client, session)
) STRICT, WITHOUT ROWID;
CREATE TABLE reported_reading (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, length INTEGER,
  at INTEGER NOT NULL, used REAL NOT NULL, resets_at INTEGER, known INTEGER NOT NULL,
  PRIMARY KEY (provider, account, window, at)
) STRICT, WITHOUT ROWID;
CREATE TABLE secret (name TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT;
INSERT INTO "secret" VALUES('caller',X'57870D2EC9B3C389836D5E54B1CD75E89FF64FEF4885138CFFA22818BC0823AE');
CREATE TABLE setting (name TEXT PRIMARY KEY, value TEXT, change TEXT NOT NULL) STRICT;
INSERT INTO "setting" VALUES('budget:storefront','"Storefront"','bce075f5-b242-402a-8b6d-7d91b0c5d310');
INSERT INTO "setting" VALUES('covers:storefront','["[\"project\",\"e0cb8d2d-917e-4ea9-ba89-1849a20b4e32\",\"shop\"]"]','bce075f5-b242-402a-8b6d-7d91b0c5d310');
INSERT INTO "setting" VALUES('share:budget:storefront','50','bce075f5-b242-402a-8b6d-7d91b0c5d310');
INSERT INTO "setting" VALUES('cover:["project","e0cb8d2d-917e-4ea9-ba89-1849a20b4e32","shop"]','"storefront"','bce075f5-b242-402a-8b6d-7d91b0c5d310');
INSERT INTO "setting" VALUES('keeps:storefront',NULL,'bce075f5-b242-402a-8b6d-7d91b0c5d310');
INSERT INTO "setting" VALUES('share:budget:storefront@codex/7d','70','1aa6f226-a914-4ff1-a124-8fcc0fd1000e');
INSERT INTO "setting" VALUES('share:cap:dependency-updates','10','bdb0be80-d29f-4627-ba17-e67aab0b58d9');
INSERT INTO "setting" VALUES('share:cap:review','100','3db15c2e-bbe2-474c-8516-e698347f3506');
INSERT INTO "setting" VALUES('share:cap:review@claude/7d','15','3db15c2e-bbe2-474c-8516-e698347f3506');
INSERT INTO "setting" VALUES('share:cap:orchestration','0','9ee98959-e209-44b7-839a-0150c7ff3052');
INSERT INTO "setting" VALUES('share:cap:building','60','7463fbe3-3717-4a81-928b-0fb05eb0212d');
INSERT INTO "setting" VALUES('share:cap:accessibility','30','a9ebe4c5-1fff-4e40-84df-6a2ef326832c');
CREATE TABLE state (name TEXT PRIMARY KEY, value INTEGER) STRICT;
INSERT INTO "state" VALUES('order',18);
INSERT INTO "state" VALUES('division-revision',8);
INSERT INTO "state" VALUES('started-at',1803895200);
INSERT INTO "state" VALUES('first-reading claude/claude-1/7d',1803891840);
INSERT INTO "state" VALUES('first-reading codex/codex-1/7d',1803891840);
INSERT INTO "state" VALUES('intervals-from',1803891600);
INSERT INTO "state" VALUES('intervals-to',1803920400);
INSERT INTO "state" VALUES('xolotl-silent-since',NULL);
CREATE TABLE thread (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, id TEXT NOT NULL,
  project TEXT NOT NULL, title TEXT NOT NULL, parent TEXT, thread_group TEXT,
  latest_run TEXT, latest_run_at INTEGER, sessions_read_for TEXT,
  provider_instance TEXT, model TEXT,
  PRIMARY KEY (workspace, id)
) STRICT;
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','bumps','docs','bumps',NULL,NULL,'run-bumps-1803895200',1803895200,'run-bumps-1803895200','claudeAgent','claude-opus-5-6');
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','baf55a2b-8d2d-4e6a-a819-75aaba9f02b9','shop','',NULL,NULL,NULL,NULL,NULL,'claudeAgent','claude-opus-5-6');
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','checks','docs','checks',NULL,NULL,'run-checks-1803895200',1803895200,'run-checks-1803895200','claudeAgent','claude-opus-5-6');
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','c837e894-2b69-47ad-9580-527b41f1da27','shop','',NULL,NULL,NULL,NULL,NULL,'claudeAgent','claude-opus-5-6');
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','builds','shop','builds',NULL,NULL,'run-builds-1803895200',1803895200,'run-builds-1803895200','claudeAgent','claude-opus-5-6');
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','6449bb26-a8f1-44c5-a90c-81736ea4649c','shop','',NULL,NULL,NULL,NULL,NULL,'claudeAgent','claude-opus-5-6');
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','steers','shop','steers',NULL,NULL,'run-steers-1803895200',1803895200,'run-steers-1803895200','claudeAgent','claude-opus-5-6');
INSERT INTO "thread" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','eadab952-e9c4-42fc-be97-47e753cc8150','shop','',NULL,NULL,NULL,NULL,NULL,'claudeAgent','claude-opus-5-6');
CREATE TABLE thread_group (id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TABLE thread_model (
  workspace TEXT NOT NULL, thread TEXT NOT NULL, provider TEXT NOT NULL,
  provider_instance TEXT NOT NULL, model TEXT NOT NULL,
  PRIMARY KEY (workspace, thread, provider),
  FOREIGN KEY (workspace, thread) REFERENCES thread ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','6449bb26-a8f1-44c5-a90c-81736ea4649c','claude','claudeAgent','claude-opus-5-6');
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','baf55a2b-8d2d-4e6a-a819-75aaba9f02b9','claude','claudeAgent','claude-opus-5-6');
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','builds','claude','claudeAgent','claude-opus-5-6');
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','bumps','claude','claudeAgent','claude-opus-5-6');
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','c837e894-2b69-47ad-9580-527b41f1da27','claude','claudeAgent','claude-opus-5-6');
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','checks','claude','claudeAgent','claude-opus-5-6');
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','eadab952-e9c4-42fc-be97-47e753cc8150','claude','claudeAgent','claude-opus-5-6');
INSERT INTO "thread_model" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','steers','claude','claudeAgent','claude-opus-5-6');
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
INSERT INTO "thread_session" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','fd611513c381b2b968d69de8c0ffcecb','builds',1803920400,15);
INSERT INTO "thread_session" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','d8e6af065abc6cefb980084c37f89001','bumps',1803920400,16);
INSERT INTO "thread_session" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','ee6df80d14b5626429b9d93040d142cd','checks',1803920400,17);
INSERT INTO "thread_session" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','68d04d519432178d92e841e5a2c6d735','steers',1803920400,18);
CREATE TABLE usage (
  -- The account and the workspace are those of then. A workspace that nobody had joined with the key yet is filled in when one does, and so is an account that nothing said.
  start INTEGER NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL, workspace TEXT, client TEXT, session TEXT, model TEXT,
  requests INTEGER NOT NULL, tokens INTEGER NOT NULL, price REAL NOT NULL, unpriced_tokens REAL NOT NULL
) STRICT;
INSERT INTO "usage" VALUES(1803895200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803895200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803895200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803895500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803895500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803895500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803895800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803895800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803895800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803896100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803896100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803896100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803896400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803896400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803896400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803896700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803896700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803896700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803897000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803897000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803897000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803897300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803897300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803897300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803897600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803897600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803897600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803897900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803897900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803897900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803898200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803898200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803898200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803898500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803898500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803898500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803898800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803898800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803898800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803899100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803899100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803899100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803899400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803899400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803899400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803899700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803899700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803899700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803900000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803900000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803900000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803900300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803900300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803900300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803900600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803900600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803900600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803900900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803900900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803900900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803901200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803901200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803901200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803901500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803901500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803901500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803901800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803901800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803901800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803902100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803902100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803902100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803902400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803902400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803902400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803902700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803902700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803902700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803903000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803903000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803903000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803903300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803903300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803903300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803903600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803903600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803903600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803903900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803903900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803903900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803904200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803904200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803904200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803904500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803904500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803904500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803904800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803904800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803904800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803905100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803905100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803905100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803905400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803905400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803905400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803905700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803905700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803905700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803906000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803906000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803906000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803906300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803906300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803906300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803906600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803906600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803906600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803906900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803906900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803906900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803907200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803907200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803907200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803907500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803907500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803907500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803907800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803907800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803907800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803908100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803908100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803908100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803908400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803908400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803908400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803908700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803908700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803908700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803909000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803909000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803909000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803909300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803909300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803909300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803909600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803909600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803909600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803909900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803909900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803909900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803910200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803910200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803910200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803910500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803910500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803910500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803910800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803910800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803910800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803911100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803911100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803911100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803911400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803911400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803911400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803911700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803911700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803911700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803912000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803912000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803912000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803912300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803912300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803912300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803912600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803912600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803912600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803912900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803912900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803912900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803913200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803913200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803913200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803913500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803913500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803913500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803913800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803913800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803913800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803914100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803914100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803914100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803914400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803914400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803914400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803914700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803914700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803914700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803915000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803915000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803915000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803915300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803915300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803915300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803915600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803915600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803915600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803915900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803915900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803915900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803916200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803916200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803916200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803916500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803916500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803916500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803916800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803916800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803916800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803917100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803917100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803917100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803917400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803917400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803917400,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803917700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803917700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803917700,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803918000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803918000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803918000,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803918300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803918300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803918300,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803918600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803918600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803918600,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803918900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803918900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803918900,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803919200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803919200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803919200,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803919500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803919500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803919500,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803919800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803919800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803919800,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
INSERT INTO "usage" VALUES(1803920100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','d8e6af065abc6cefb980084c37f89001','claude-opus-5-6',1,1000,1.25,0.0);
INSERT INTO "usage" VALUES(1803920100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','ee6df80d14b5626429b9d93040d142cd','claude-opus-5-6',1,1000,0.58333333333333337,0.0);
INSERT INTO "usage" VALUES(1803920100,'claude','claude-1','e0cb8d2d-917e-4ea9-ba89-1849a20b4e32','agents/build-box','fd611513c381b2b968d69de8c0ffcecb','claude-opus-5-6',1,1000,1.1666666666666667,0.0);
CREATE TABLE usage_limit (
  provider TEXT NOT NULL, account TEXT NOT NULL, window TEXT NOT NULL, length INTEGER,
  -- Where the last settled period left off, as JSON: {at, readFrom, ended: {resetsAt, used}}, and what was learned until then: {since, stretches: [number], low: [{since, to, figure}]}.
  beginning TEXT, learned TEXT,
  -- When a reading that is kept first showed it with its length, and until when its intervals were gone through, each once.
  known INTEGER, reached INTEGER,
  PRIMARY KEY (provider, account, window)
) STRICT;
INSERT INTO "usage_limit" VALUES('claude','claude-1','7d',604800,NULL,NULL,1803891899,1803920400);
INSERT INTO "usage_limit" VALUES('codex','codex-1','7d',604800,NULL,NULL,1803891899,1803920400);
CREATE TABLE workflow (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  workflow TEXT NOT NULL,
  owner TEXT NOT NULL,
  at INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (workspace, workflow)
) STRICT, WITHOUT ROWID;
CREATE TABLE workspace (id TEXT PRIMARY KEY, joined_at INTEGER NOT NULL, removed_at INTEGER) STRICT;
INSERT INTO "workspace" VALUES('e0cb8d2d-917e-4ea9-ba89-1849a20b4e32',1803891600,NULL);
CREATE TABLE workspace_account (
  workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE, provider TEXT NOT NULL, account TEXT NOT NULL,
  since INTEGER NOT NULL, since_number INTEGER NOT NULL, until INTEGER, until_number INTEGER
) STRICT;
CREATE TABLE workspace_removal (
  change TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspace ON DELETE CASCADE,
  number INTEGER NOT NULL, at INTEGER NOT NULL, settled_to INTEGER,
  undone_at INTEGER, undone_number INTEGER, rejoined_at INTEGER, rejoined_number INTEGER
) STRICT;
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
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('joining',1);
PRAGMA application_id = 1114795347;
PRAGMA user_version = 1;
COMMIT;
