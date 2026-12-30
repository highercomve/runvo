CREATE TABLE conversations (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE chat_messages (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX chat_messages_conversation ON chat_messages(json_extract(body, '$.conversation'));
CREATE UNIQUE INDEX chat_messages_request ON chat_messages(json_extract(body, '$.request'));
CREATE UNIQUE INDEX conversations_request ON conversations(json_extract(body, '$.request'));
