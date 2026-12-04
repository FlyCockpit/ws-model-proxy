SELECT id FROM api_key WHERE id = 'fx-login-key' AND (
  kind <> 'KEY' OR "lookupPrefix" IS DISTINCT FROM 'fixture-login-prefix'
  OR "secretDigest" IS DISTINCT FROM 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' OR "oauthBinding" IS NOT NULL
  OR "oauthClientId" IS NOT NULL OR "oauthScopes" IS NULL OR cardinality("oauthScopes") <> 0
);
