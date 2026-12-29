CREATE INDEX IF NOT EXISTS triggers_run_source ON triggers (json_extract(body, '$.runSource'));
CREATE INDEX IF NOT EXISTS starts_run_trigger ON start_requests (json_extract(body, '$.runTrigger'));
CREATE INDEX IF NOT EXISTS starts_follows ON start_requests (json_extract(body, '$.follows'));
