CREATE TABLE asks (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX asks_state_project ON asks (json_extract(body, '$.state'), json_extract(body, '$.project'), id DESC);
