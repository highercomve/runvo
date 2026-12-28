CREATE TABLE knowledge_items (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  kind TEXT NOT NULL CHECK (kind = 'lesson'),
  state TEXT NOT NULL CHECK (state IN ('suggested', 'in_use', 'rejected', 'retired')),
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  attempt_id TEXT
) WITHOUT ROWID;
CREATE INDEX knowledge_by_project ON knowledge_items (project_id, state);
CREATE INDEX knowledge_by_attempt ON knowledge_items (attempt_id);
CREATE TABLE knowledge_versions (
  item_id TEXT NOT NULL REFERENCES knowledge_items(id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  applies_when TEXT NOT NULL,
  body TEXT NOT NULL,
  actor TEXT NOT NULL,
  run_id TEXT,
  step_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, version)
) WITHOUT ROWID;
CREATE TRIGGER knowledge_no_update BEFORE UPDATE ON knowledge_versions BEGIN SELECT raise(ABORT, 'versions never change'); END;
CREATE TABLE knowledge_decisions (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES knowledge_items(id),
  version INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject', 'retire', 'edit')),
  actor TEXT NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX knowledge_decisions_by_item ON knowledge_decisions (item_id, decision);
