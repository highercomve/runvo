CREATE INDEX IF NOT EXISTS pins_run ON pins (json_extract(body, '$.run'), id DESC);
