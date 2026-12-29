CREATE TABLE learners (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE learning_sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX learning_sessions_by_project ON learning_sessions(json_extract(body, '$.project'));
CREATE INDEX learning_sessions_active ON learning_sessions(json_extract(body, '$.active'));
ALTER TABLE knowledge_items ADD COLUMN learning_id TEXT;
CREATE INDEX learning_runs_end ON runs(json_extract(body, '$.project'), json_extract(body, '$.end'));
CREATE INDEX learning_pipeline_end ON runs(json_extract(body, '$.pipeline'), json_extract(body, '$.end'))
  WHERE json_extract(body, '$.trust') = 'trusted';
CREATE INDEX learning_answers_at ON asks(json_extract(body, '$.project'), json_extract(body, '$.at'))
  WHERE json_extract(body, '$.state') = 'answered';
CREATE INDEX learning_explanations_at ON executions(json_extract(body, '$.explanation.acceptedAt'));
CREATE INDEX learning_decisions_at ON knowledge_decisions(at);
CREATE INDEX learning_versions_run ON knowledge_versions(run_id);
CREATE INDEX learning_sources_run ON knowledge_sources(kind, ref);
