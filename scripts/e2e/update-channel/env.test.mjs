import assert from "node:assert/strict";
import test from "node:test";
import { createRunServerEnv } from "./env.mjs";

test("every case and server in a run shares the database secrets", () => {
  const buildEnv = createRunServerEnv();
  const first = buildEnv({
    origin: "http://127.0.0.1:1001",
    artifactUrl: "http://127.0.0.1:1002",
    rollbackSecs: 180,
  });
  assert.match(first.BETTER_AUTH_SECRET, /^[A-Za-z0-9_-]{64}$/);
  assert.match(first.WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS, /^compat:[A-Za-z0-9+/]{43}=$/);
  for (const mode of ["bootstrap", "current", "bump", "next-case"]) {
    const next = buildEnv({
      origin: "http://127.0.0.1:2001",
      artifactUrl: "http://127.0.0.1:2002",
      rollbackSecs: 30,
    });
    assert.equal(next.BETTER_AUTH_SECRET, first.BETTER_AUTH_SECRET, mode);
    assert.equal(
      next.WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS,
      first.WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS,
      mode,
    );
    assert.equal(next.BETTER_AUTH_URL, "http://127.0.0.1:2001");
    assert.equal(next.WMP_CLI_RELEASE_BASE_URL, "http://127.0.0.1:2002");
    assert.equal(next.WSMP_COMPAT_ROLLBACK_SECS, "30");
    next.BETTER_AUTH_SECRET = "mutated";
  }
  const other = createRunServerEnv()({ origin: "http://127.0.0.1:1001" });
  assert.notEqual(other.BETTER_AUTH_SECRET, first.BETTER_AUTH_SECRET);
  assert.notEqual(
    other.WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS,
    first.WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS,
  );
});
