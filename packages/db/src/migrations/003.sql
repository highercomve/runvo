CREATE INDEX executions_attempt ON executions (json_extract(body, '$.attempt'), id DESC);
CREATE INDEX executions_open_log ON executions (json_type(body, '$.logOver'), id DESC);
