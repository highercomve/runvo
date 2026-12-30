UPDATE conversations
SET body = json_set(body, '$.resumes', json_object(json_extract(body, '$.resume.agent'), json_extract(body, '$.resume')))
WHERE json_type(body, '$.resume') = 'object' AND json_type(body, '$.resume.agent') = 'text';
