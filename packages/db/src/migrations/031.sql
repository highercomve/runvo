ALTER TABLE knowledge_items ADD COLUMN done_at INTEGER;
CREATE TABLE idea_runs (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL UNIQUE,
  change_ref TEXT,
  published_refs TEXT,
  change_edits TEXT
);
CREATE INDEX idea_runs_by_item ON idea_runs(item_id);
CREATE TABLE idea_answers (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('yes','no','not_sure')),
  sentence TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX idea_answers_by_item ON idea_answers(item_id);
CREATE TABLE idea_merges (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE INDEX runs_pipeline_begin ON runs (json_extract(body, '$.pipeline'), json_extract(body, '$.begin'));
CREATE INDEX asks_run ON asks (json_extract(body, '$.run'));
CREATE TRIGGER idea_run_removed AFTER DELETE ON runs
WHEN EXISTS (SELECT 1 FROM idea_runs WHERE run_id = OLD.id)
BEGIN
  INSERT INTO events(body) VALUES (json_object(
    'at', coalesce(json_extract(OLD.body, '$.end'), json_extract(OLD.body, '$.begin'), 0),
    'about', json_object(), 'is', 'changed', 'data', json_object('what', 'knowledge')
  ));
END;
