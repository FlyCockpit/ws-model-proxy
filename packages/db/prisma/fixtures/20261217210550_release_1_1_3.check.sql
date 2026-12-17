-- from 20261209190000_relay_request_adapter_error.check.sql
SELECT id FROM relay_request WHERE id = 'fx-adapter-request' AND (
  status <> 'FAILED' OR "errorClass" IS DISTINCT FROM 'protocol_error' OR "adapterError" IS NOT NULL
);
