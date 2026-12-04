-- Existing secret keys survive the addition of model OAuth grants. Synthetic data only.
SELECT set_config('wsmp.fences', ',*,', true);
INSERT INTO "user" (id, name, email, slug) VALUES ('fx-login-owner', 'Login fixture', 'login-fixture@example.test', 'fx-login-owner');
INSERT INTO api_key (id, "userId", name, "lookupPrefix", "secretDigest")
VALUES ('fx-login-key', 'fx-login-owner', 'Existing key', 'fixture-login-prefix', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
