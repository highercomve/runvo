ALTER TABLE knowledge_uses ADD COLUMN reviewed INTEGER;
ALTER TABLE knowledge_proposals ADD COLUMN feedback TEXT;
CREATE INDEX knowledge_last_use ON knowledge_uses(item_id, at DESC);
CREATE INDEX knowledge_by_scope_state_id ON knowledge_items(project_id, state, id DESC);
CREATE INDEX knowledge_decision_dates ON knowledge_decisions(item_id, decision, at);
CREATE INDEX knowledge_internet_due ON knowledge_items(coalesce(confirmed_at, created_at)) WHERE state = 'in_use' AND from_internet = 1;

-- Earlier confirmations already answered reports older than the confirmation.
UPDATE knowledge_uses AS u SET reviewed = 1
WHERE u.verdict = 'wrong' AND EXISTS (
  SELECT 1 FROM knowledge_decisions d
  WHERE d.item_id = u.item_id AND d.version = u.version AND d.decision = 'still_true'
    AND d.at > coalesce(u.feedback_at, u.at)
);

-- Reviews created by wrong feedback used to be shown as requests to confirm old knowledge.
UPDATE knowledge_proposals AS p
SET action = 'feedback',
    feedback = (
      SELECT json_group_array(json_object('id', id, 'run', run_id, 'sentence', coalesce(sentence, '')))
      FROM (
        SELECT u.id, u.run_id, u.sentence
        FROM knowledge_uses u JOIN runs r ON r.id = u.run_id
        WHERE u.item_id = p.target_id AND u.version = p.target_version
          AND u.verdict = 'wrong' AND u.reviewed IS NULL AND json_extract(r.body, '$.trust') = 'trusted'
        GROUP BY u.run_id
        ORDER BY max(coalesce(u.feedback_at, u.at)) DESC, u.id DESC
        LIMIT 2
      )
    )
WHERE p.action = 'confirm' AND p.reason = 'Two different runs reported that this entry was wrong.'
  AND EXISTS (SELECT 1 FROM knowledge_items i WHERE i.id = p.id AND i.state = 'suggested');

ALTER TABLE knowledge_items ADD COLUMN last_used_day INTEGER;
ALTER TABLE knowledge_items ADD COLUMN approved_at INTEGER;
UPDATE knowledge_items SET
  last_used_day = (SELECT u.at - u.at % 86400000 FROM knowledge_uses u WHERE u.item_id = knowledge_items.id ORDER BY u.at DESC LIMIT 1),
  approved_at = (SELECT d.at FROM knowledge_decisions d WHERE d.item_id = knowledge_items.id AND d.decision = 'approve' ORDER BY d.at DESC LIMIT 1);

-- The day is only an index bound. The filter checks and shows the exact time from saved uses.
ALTER TABLE knowledge_items ADD COLUMN unused_since INTEGER AS
  (max(coalesce(last_used_day, created_at), coalesce(approved_at, confirmed_at, created_at))) VIRTUAL;
CREATE INDEX knowledge_unused_by_scope ON knowledge_items(project_id, unused_since, id DESC) WHERE state = 'in_use';
CREATE INDEX knowledge_unused_everywhere ON knowledge_items(unused_since, id DESC) WHERE state = 'in_use';
CREATE INDEX knowledge_topic_counts ON knowledge_items(project_id, topic, state, id) WHERE topic <> '' AND state <> 'suggested';

CREATE TRIGGER knowledge_use_day_insert AFTER INSERT ON knowledge_uses BEGIN
  UPDATE knowledge_items SET last_used_day = new.at - new.at % 86400000
  WHERE id = new.item_id AND (last_used_day IS NULL OR last_used_day < new.at - new.at % 86400000);
END;
CREATE TRIGGER knowledge_use_day_update AFTER UPDATE OF at ON knowledge_uses
WHEN old.at - old.at % 86400000 <> new.at - new.at % 86400000 BEGIN
  UPDATE knowledge_items SET last_used_day = new.at - new.at % 86400000
  WHERE id = new.item_id AND (last_used_day IS NULL OR last_used_day < new.at - new.at % 86400000);
END;
CREATE TRIGGER knowledge_use_day_delete AFTER DELETE ON knowledge_uses BEGIN
  UPDATE knowledge_items SET last_used_day = (
    SELECT u.at - u.at % 86400000 FROM knowledge_uses u WHERE u.item_id = old.item_id ORDER BY u.at DESC LIMIT 1
  ) WHERE id = old.item_id AND last_used_day = old.at - old.at % 86400000;
END;
CREATE TRIGGER knowledge_approval_date AFTER INSERT ON knowledge_decisions WHEN new.decision = 'approve' BEGIN
  UPDATE knowledge_items SET approved_at = new.at
  WHERE id = new.item_id AND (approved_at IS NULL OR approved_at < new.at);
END;
