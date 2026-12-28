CREATE TABLE logins (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE activities (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX activities_attempt ON activities (json_extract(body, '$.attempt'), id DESC);
CREATE INDEX activities_key ON activities (json_extract(body, '$.attempt'), json_extract(body, '$.key'));
