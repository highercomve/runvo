DROP TRIGGER knowledge_no_update;
DROP INDEX knowledge_by_project;
DROP INDEX knowledge_by_attempt;
DROP INDEX knowledge_decisions_by_item;
ALTER TABLE knowledge_versions RENAME TO old_knowledge_versions;
ALTER TABLE knowledge_decisions RENAME TO old_knowledge_decisions;
ALTER TABLE knowledge_items RENAME TO old_knowledge_items;

CREATE TABLE knowledge_items (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('lesson','finding','decision','how-to','pitfall','idea')),
  state TEXT NOT NULL CHECK (state IN ('suggested','in_use','still_true','rejected','retired')),
  topic TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL,
  from_internet INTEGER NOT NULL DEFAULT 0,
  always_given INTEGER NOT NULL DEFAULT 1,
  confirmed_at INTEGER,
  created_at INTEGER NOT NULL,
  attempt_id TEXT
) WITHOUT ROWID;
CREATE TABLE knowledge_versions (
  item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  applies_when TEXT NOT NULL,
  body TEXT NOT NULL,
  actor TEXT NOT NULL,
  run_id TEXT,
  step_id TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, version)
) WITHOUT ROWID;
CREATE TABLE knowledge_decisions (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject','still_true','retire','edit')),
  actor TEXT NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO knowledge_items(id, project_id, kind, state, version, created_at, confirmed_at, attempt_id)
  SELECT id, project_id, kind, state, version, created_at, confirmed_at, attempt_id FROM old_knowledge_items;
INSERT INTO knowledge_versions(item_id, version, title, applies_when, body, actor, run_id, step_id, created_at)
  SELECT item_id, version, title, applies_when, body, actor, run_id, step_id, created_at FROM old_knowledge_versions;
INSERT INTO knowledge_decisions SELECT * FROM old_knowledge_decisions;
DROP TABLE old_knowledge_versions;
DROP TABLE old_knowledge_decisions;
DROP TABLE old_knowledge_items;

CREATE TABLE knowledge_sources (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('link','run','commit','issue','file','person')),
  ref TEXT NOT NULL,
  web_ref TEXT,
  at_commit TEXT,
  quote TEXT,
  seen_at INTEGER NOT NULL,
  FOREIGN KEY (item_id, version) REFERENCES knowledge_versions(item_id, version) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TABLE knowledge_links (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  to_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('supports','contradicts','replaces','part_of','led_to')),
  UNIQUE (from_id, to_id, relation)
) WITHOUT ROWID;
CREATE TABLE knowledge_uses (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  how TEXT NOT NULL CHECK (how IN ('given','searched')),
  verdict TEXT CHECK (verdict IN ('helped','not_needed','wrong')),
  sentence TEXT,
  feedback_at INTEGER,
  at INTEGER NOT NULL,
  FOREIGN KEY (item_id, version) REFERENCES knowledge_versions(item_id, version) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TABLE knowledge_proposals (
  id TEXT PRIMARY KEY REFERENCES knowledge_items(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  target_version INTEGER NOT NULL,
  other_id TEXT REFERENCES knowledge_items(id) ON DELETE CASCADE,
  other_version INTEGER,
  action TEXT NOT NULL,
  reason TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE knowledge_calls (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  result TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX knowledge_by_project ON knowledge_items(project_id, state, topic);
CREATE INDEX knowledge_by_attempt ON knowledge_items(attempt_id);
CREATE INDEX knowledge_decisions_by_item ON knowledge_decisions(item_id, decision);
CREATE INDEX sources_by_web_ref ON knowledge_sources(web_ref) WHERE web_ref IS NOT NULL;
CREATE INDEX sources_by_item ON knowledge_sources(item_id, version);
CREATE INDEX knowledge_uses_by_item ON knowledge_uses(item_id, version);
CREATE INDEX knowledge_proposals_by_target ON knowledge_proposals(target_id);
CREATE INDEX knowledge_proposals_by_other ON knowledge_proposals(other_id);
CREATE INDEX knowledge_links_by_target ON knowledge_links(to_id);
CREATE INDEX knowledge_calls_by_project ON knowledge_calls(project_id);
CREATE TRIGGER knowledge_no_update BEFORE UPDATE ON knowledge_versions BEGIN SELECT raise(ABORT, 'versions never change'); END;

CREATE VIRTUAL TABLE knowledge_text USING fts5(item_id UNINDEXED, title, body, topic, applies_when, tokenize='porter unicode61 remove_diacritics 2');
CREATE TABLE knowledge_text_ids (rowid INTEGER PRIMARY KEY, item_id TEXT NOT NULL UNIQUE);
INSERT INTO knowledge_text_ids(item_id) SELECT id FROM knowledge_items;
CREATE VIEW searchable_knowledge AS
  SELECT t.rowid, i.id AS item_id, v.title, v.body, i.topic, v.applies_when
  FROM knowledge_items i JOIN knowledge_versions v ON v.item_id = i.id AND v.version = i.version
  JOIN knowledge_text_ids t ON t.item_id = i.id
  WHERE i.state = 'in_use';
INSERT INTO knowledge_text(rowid, item_id, title, body, topic, applies_when) SELECT * FROM searchable_knowledge;
CREATE TRIGGER knowledge_index_item_insert AFTER INSERT ON knowledge_items BEGIN
  INSERT INTO knowledge_text_ids(item_id) VALUES (new.id);
  INSERT INTO knowledge_text(rowid, item_id, title, body, topic, applies_when) SELECT * FROM searchable_knowledge WHERE item_id = new.id;
END;
CREATE TRIGGER knowledge_index_version_insert AFTER INSERT ON knowledge_versions BEGIN
  INSERT INTO knowledge_text(rowid, item_id, title, body, topic, applies_when) SELECT * FROM searchable_knowledge WHERE item_id = new.item_id AND new.version =
    (SELECT version FROM knowledge_items WHERE id = new.item_id);
END;
CREATE TRIGGER knowledge_index_item_update AFTER UPDATE OF state, version, topic ON knowledge_items
WHEN old.state = 'in_use' OR new.state = 'in_use' BEGIN
  DELETE FROM knowledge_text WHERE rowid = (SELECT rowid FROM knowledge_text_ids WHERE item_id = old.id);
  INSERT INTO knowledge_text(rowid, item_id, title, body, topic, applies_when) SELECT * FROM searchable_knowledge WHERE item_id = new.id;
END;
CREATE TRIGGER knowledge_index_item_delete AFTER DELETE ON knowledge_items BEGIN
  DELETE FROM knowledge_text WHERE rowid = (SELECT rowid FROM knowledge_text_ids WHERE item_id = old.id);
  DELETE FROM knowledge_text_ids WHERE item_id = old.id;
  DELETE FROM knowledge_items WHERE id IN (SELECT id FROM knowledge_proposals WHERE target_id = old.id OR other_id = old.id);
  DELETE FROM knowledge_proposals WHERE id = old.id OR target_id = old.id OR other_id = old.id;
  DELETE FROM knowledge_sources WHERE item_id = old.id;
  DELETE FROM knowledge_uses WHERE item_id = old.id;
  DELETE FROM knowledge_links WHERE from_id = old.id OR to_id = old.id;
  DELETE FROM knowledge_decisions WHERE item_id = old.id;
  DELETE FROM knowledge_versions WHERE item_id = old.id;
END;
CREATE TRIGGER knowledge_index_version_delete AFTER DELETE ON knowledge_versions WHEN old.version =
  (SELECT version FROM knowledge_items WHERE id = old.item_id) BEGIN
  DELETE FROM knowledge_text WHERE rowid = (SELECT rowid FROM knowledge_text_ids WHERE item_id = old.item_id);
END;
-- A project is removed by marking its row, while its completed runs remain.
CREATE TRIGGER knowledge_project_removed AFTER UPDATE OF body ON projects
WHEN json_extract(new.body, '$.removedAt') IS NOT NULL BEGIN
  DELETE FROM knowledge_items WHERE project_id = new.id;
  DELETE FROM knowledge_calls WHERE project_id = new.id;
END;
DELETE FROM knowledge_items WHERE project_id IN (SELECT id FROM projects WHERE json_extract(body, '$.removedAt') IS NOT NULL);
