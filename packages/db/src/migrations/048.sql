CREATE TABLE desktop_notifications (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX desktop_notifications_user ON desktop_notifications (json_extract(body, '$.user'), id);
-- Keep the newest 256 notices. The feed reads at most this many per request.
CREATE TRIGGER desktop_notifications_keep_recent AFTER INSERT ON desktop_notifications
BEGIN
  DELETE FROM desktop_notifications WHERE id < (
    SELECT id FROM desktop_notifications ORDER BY id DESC LIMIT 1 OFFSET 255
  );
END;
CREATE INDEX api_keys_user_may ON api_keys (json_extract(body, '$.user'), json_extract(body, '$.may'));
