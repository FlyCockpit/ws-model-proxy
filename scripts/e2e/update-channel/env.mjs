import { randomBytes } from "node:crypto";

/** Create once per isolated database run. Retained users still need the same pepper
 * on every bootstrap/current/bump start, even when fenced cleanup cannot delete them.
 */
export function createRunServerEnv() {
  const secrets = Object.freeze({
    BETTER_AUTH_SECRET: randomBytes(48).toString("base64url"),
    WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS: `compat:${randomBytes(32).toString("base64")}`,
  });
  return ({ origin, artifactUrl, rollbackSecs }) => ({
    ...secrets,
    BETTER_AUTH_URL: origin,
    WMP_CLI_RELEASE_BASE_URL: artifactUrl,
    WSMP_COMPAT_ROLLBACK_SECS: String(rollbackSecs),
  });
}
