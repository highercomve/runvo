CREATE TABLE chat_cards (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX chat_cards_conversation ON chat_cards(json_extract(body, '$.conversation'));
