CREATE TABLE IF NOT EXISTS trigger_events (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS starts_http_trigger ON start_requests (json_extract(body, '$.httpTrigger'), id DESC);
