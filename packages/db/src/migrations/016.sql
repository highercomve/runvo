CREATE TABLE saved_agents (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE saved_agent_versions (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
CREATE INDEX saved_agent_versions_name ON saved_agent_versions (json_extract(body, '$.name'));
CREATE TRIGGER saved_agent_versions_no_update BEFORE UPDATE ON saved_agent_versions BEGIN SELECT raise(ABORT, 'versions never change'); END;
