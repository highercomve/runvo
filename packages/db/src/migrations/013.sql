CREATE TABLE skills (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE UNIQUE INDEX skills_name ON skills (json_extract(body, '$.name'));
CREATE TABLE skill_revisions (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
