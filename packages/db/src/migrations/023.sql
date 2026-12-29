-- Keep historical entries out of the in-use corpus used to rank agent searches.
CREATE VIRTUAL TABLE knowledge_history_text USING fts5(
  item_id UNINDEXED, title, body, topic, applies_when, tokenize='porter unicode61 remove_diacritics 2'
);
CREATE VIEW searchable_knowledge_history AS
  SELECT t.rowid, i.id AS item_id, v.title, v.body, i.topic, v.applies_when
  FROM knowledge_items i JOIN knowledge_versions v ON v.item_id = i.id AND v.version = i.version
  JOIN knowledge_text_ids t ON t.item_id = i.id
  WHERE i.state IN ('still_true', 'rejected', 'retired')
    AND NOT EXISTS (SELECT 1 FROM knowledge_proposals p WHERE p.id = i.id);

INSERT INTO knowledge_history_text(rowid, item_id, title, body, topic, applies_when) SELECT * FROM searchable_knowledge_history;

CREATE TRIGGER knowledge_history_item_update AFTER UPDATE OF state, version, topic ON knowledge_items
WHEN old.state IN ('still_true', 'rejected', 'retired') OR new.state IN ('still_true', 'rejected', 'retired') BEGIN
  DELETE FROM knowledge_history_text WHERE rowid = (SELECT rowid FROM knowledge_text_ids WHERE item_id = old.id);
  INSERT INTO knowledge_history_text(rowid, item_id, title, body, topic, applies_when) SELECT * FROM searchable_knowledge_history WHERE item_id = new.id;
END;
CREATE TRIGGER knowledge_history_version_insert AFTER INSERT ON knowledge_versions
WHEN new.version = (SELECT version FROM knowledge_items WHERE id = new.item_id) BEGIN
  INSERT INTO knowledge_history_text(rowid, item_id, title, body, topic, applies_when) SELECT * FROM searchable_knowledge_history WHERE item_id = new.item_id;
END;
CREATE TRIGGER knowledge_history_version_delete AFTER DELETE ON knowledge_versions
WHEN old.version = (SELECT version FROM knowledge_items WHERE id = old.item_id) BEGIN
  DELETE FROM knowledge_history_text WHERE item_id = old.item_id;
END;
CREATE TRIGGER knowledge_history_item_delete BEFORE DELETE ON knowledge_items BEGIN
  DELETE FROM knowledge_history_text WHERE rowid = (SELECT rowid FROM knowledge_text_ids WHERE item_id = old.id);
END;
