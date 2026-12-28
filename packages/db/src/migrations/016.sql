UPDATE executions
SET body = json_remove(json_set(body, '$.tools', json_array(json_extract(body, '$.tool'))), '$.tool')
WHERE json_type(body, '$.tool') = 'object';
