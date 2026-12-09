-- A completed request written before adapterError was added.
SELECT set_config('wsmp.fences', ',*,', true);
INSERT INTO "user" (id, name, email, slug)
VALUES ('fx-adapter-owner', 'Adapter fixture', 'adapter-fixture@example.test', 'fx-adapter-owner');
INSERT INTO relay_request (id, "userId", source, status, "errorClass", "completedAt")
VALUES ('fx-adapter-request', 'fx-adapter-owner', 'TEST', 'FAILED', 'protocol_error', now());
