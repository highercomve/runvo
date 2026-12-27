CREATE INDEX IF NOT EXISTS runs_queue_key_state ON runs (json_extract(body, '$.queueKey'), json_extract(body, '$.queueState'), id DESC);
