CREATE TABLE telegram_bot (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE telegram_updates (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE telegram_messages (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE telegram_questions (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX telegram_question_ask ON telegram_questions (json_extract(body, '$.ask'), id);
CREATE INDEX telegram_message_deferred ON telegram_messages (json_extract(body, '$.deliveryGeneration'), json_extract(body, '$.deferred'));
CREATE INDEX telegram_message_batch ON telegram_messages (json_extract(body, '$.generation'), json_extract(body, '$.pending'), id);
CREATE INDEX telegram_message_reply ON telegram_messages (json_extract(body, '$.generation'), json_extract(body, '$.remote'));
