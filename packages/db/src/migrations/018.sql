CREATE TRIGGER delete_run_explanations AFTER DELETE ON runs
BEGIN
  UPDATE executions
    SET body = json_remove(body, '$.explanation.result', '$.explanation.input', '$.explanation.instructions')
    WHERE json_extract(body, '$.run') = OLD.id
      AND json_type(body, '$.explanation') = 'object'
      AND json_extract(body, '$.cleaned') = 0;
  DELETE FROM executions
    WHERE json_extract(body, '$.run') = OLD.id
      AND json_type(body, '$.explanation') = 'object'
      AND json_extract(body, '$.cleaned') = 1;
END;
