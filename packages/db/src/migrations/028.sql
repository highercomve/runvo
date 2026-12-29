CREATE TABLE pipeline_proposals (id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK (json_valid(body)));
CREATE INDEX pipeline_proposals_key_state ON pipeline_proposals (json_extract(body, '$.key'), json_extract(body, '$.state'));
CREATE INDEX pipeline_proposals_target_state ON pipeline_proposals (json_extract(body, '$.pipeline'), json_extract(body, '$.state'));
