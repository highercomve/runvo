CREATE TABLE model_lists (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
INSERT INTO model_lists (id, body) VALUES ('building', '{"id":"building","version":1,"levels":[[{"agent":"claude","model":"opus","effort":"medium"},{"agent":"codex","model":"gpt-6.2-sol","effort":"medium"}],[{"agent":"agy","model":"gemini-4-neon","effort":"medium"}]]}');
