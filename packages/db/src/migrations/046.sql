CREATE TABLE chat_secrets (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX chat_secrets_conversation ON chat_secrets(json_extract(body, '$.conversation'));
CREATE INDEX chat_secrets_program ON chat_secrets(json_extract(body, '$.program'));
