-- Keep recovery's headers small so listing calls never touches their bodies.
-- These are derived only from the masked rows, including on replacement and retention.
CREATE TABLE activity_headers (
  id TEXT PRIMARY KEY,
  attempt TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  is_call INTEGER NOT NULL,
  has_detail INTEGER NOT NULL
) WITHOUT ROWID;

CREATE VIEW activity_header_source AS
WITH fields AS (
  SELECT id, json_extract(body, '$.attempt') AS attempt,
    json_extract(body, '$.activity.title') AS title,
    json_extract(body, '$.activity.status') AS status,
    json_extract(body, '$.activity.kind') AS kind,
    json_type(body, '$.activity.result') IS NOT NULL AS has_result
  FROM activities
), calls AS (
  SELECT *, kind IN ('tool_call', 'mcp_call', 'command', 'file_edit', 'search', 'subagent') AS is_call
  FROM fields
)
SELECT id, attempt, title, status, is_call,
  (kind IN ('message', 'thinking') OR has_result) AS has_detail
FROM calls WHERE is_call OR kind IN ('message', 'thinking');

INSERT INTO activity_headers SELECT * FROM activity_header_source;
CREATE INDEX activity_headers_calls ON activity_headers(attempt, id DESC) WHERE is_call;
CREATE INDEX activity_headers_details ON activity_headers(attempt, id DESC) WHERE has_detail;

CREATE TRIGGER activity_header_added AFTER INSERT ON activities BEGIN
  INSERT INTO activity_headers SELECT * FROM activity_header_source WHERE id = new.id;
END;
CREATE TRIGGER activity_header_changed AFTER UPDATE ON activities BEGIN
  DELETE FROM activity_headers WHERE id = old.id;
  INSERT INTO activity_headers SELECT * FROM activity_header_source WHERE id = new.id;
END;
CREATE TRIGGER activity_header_removed AFTER DELETE ON activities BEGIN
  DELETE FROM activity_headers WHERE id = old.id;
END;
