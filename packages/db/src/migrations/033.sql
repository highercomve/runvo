CREATE TABLE confirmed_texts (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX confirmed_texts_project ON confirmed_texts (json_extract(body, '$.project'));
