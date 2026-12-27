CREATE TABLE IF NOT EXISTS triggers (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS triggers_pipeline ON triggers (json_extract(body, '$.pipeline'), id DESC);
CREATE INDEX IF NOT EXISTS triggers_project ON triggers (json_extract(body, '$.project'), id DESC);
CREATE INDEX IF NOT EXISTS start_requests_schedule ON start_requests (json_extract(body, '$.scheduleId'), json_extract(body, '$.state'));
CREATE INDEX IF NOT EXISTS runs_schedule ON runs (json_extract(body, '$.scheduleId'), id DESC);
