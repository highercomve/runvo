CREATE TABLE chat_files (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX chat_files_conversation ON chat_files(json_extract(body, '$.conversation'));
-- Each conversation keeps the choice that counted for it until now.
UPDATE conversations SET body = json_set(body, '$.choice', json((SELECT json_extract(body, '$.value') FROM settings WHERE id = 'main_agent')))
  WHERE EXISTS (SELECT 1 FROM settings WHERE id = 'main_agent' AND json_type(body, '$.value') = 'object');
-- And so does each message that waits, with the name that the CLI gave the model.
UPDATE chat_messages SET body = json_set(body, '$.choice', json((SELECT json_set(c.choice, '$.name', coalesce(
    (SELECT json_extract(m.value, '$.name') FROM logins l, json_each(l.body, '$.models') m
      WHERE json_extract(l.body, '$.main') AND json_extract(l.body, '$.agent') = json_extract(c.choice, '$.agent') AND json_extract(m.value, '$.id') = json_extract(c.choice, '$.model')),
    json_extract(c.choice, '$.model'))) FROM (SELECT json_extract(s.body, '$.value') AS choice FROM settings s WHERE s.id = 'main_agent') c)))
  WHERE json_extract(body, '$.state') = 'waiting' AND EXISTS (SELECT 1 FROM settings WHERE id = 'main_agent' AND json_type(body, '$.value') = 'object');
