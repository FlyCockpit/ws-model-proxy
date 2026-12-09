SELECT id FROM relay_request WHERE id = 'fx-adapter-request' AND (
  status <> 'FAILED' OR "errorClass" IS DISTINCT FROM 'protocol_error' OR "adapterError" IS NOT NULL
);
