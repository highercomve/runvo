CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE UNIQUE INDEX push_subscriptions_device ON push_subscriptions (json_extract(body, '$.user'), json_extract(body, '$.device'));
CREATE INDEX push_subscriptions_session ON push_subscriptions (json_extract(body, '$.session'));
CREATE TABLE push_batches (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
