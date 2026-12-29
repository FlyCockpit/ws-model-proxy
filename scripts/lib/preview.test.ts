import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  givenAccount,
  loadPreviewCredentials,
  PREVIEW_PORTS,
  previewEnv,
  previewOrigin,
} from "./preview.ts";

describe("previewEnv", () => {
  it("replaces every hostile service, sign-in, mail, mock and escape setting", () => {
    const hostile = {
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://admin@prod.example.com/prod",
      BETTER_AUTH_URL: "https://prod.example.com",
      BETTER_AUTH_SECRET: "prod",
      BETTER_AUTH_SECRET_PREVIOUS: "prod",
      CORS_ORIGIN: "https://prod.example.com",
      PUBLIC_APP_URL: "https://prod.example.com",
      SIGNUP_ENABLED: "true",
      ADMIN_EMAIL: "prod@example.com",
      SMTP_HOST: "prod.example.com",
      SMTP_PORT: "25",
      SMTP_USER: "prod",
      SMTP_PASS: "prod",
      SMTP_FROM: "prod@example.com",
      OPENROUTER_API_KEY: "prod",
      ANTHROPIC_API_KEY: "prod",
      WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS: "prod",
      SERVER_PORT: "3000",
      PORT: "3000",
      VITE_DEV_PORT: "3001",
      VITE_DEV_SERVER_URL: "https://prod.example.com",
      VITE_MOCK: "1",
      VITE_SERVER_URL: "https://prod.example.com",
      MEDIA_STORAGE: "local",
      BACKUP_ENABLED: "true",
      EXPECTED_DB: "prod",
      EXPECTED_PORT: "5432",
      ASSERT_LOCAL_DB_ESCAPE: "prod",
      ALLOW_NONLOCAL_DB_SEED: "prod",
      ALLOW_NONLOCAL_DB_MIGRATE_APPLY: "prod",
      DEV_SERVICES_NAME: "prod-dev",
      DEV_POSTGRES_PASSWORD: "prod",
      DEV_POSTGRES_DATA_DIR: "/var/lib/postgresql/data",
      DEV_POSTGRES_VOLUME_NAME: "ws-model-proxy-dev_wsmp_dev_postgres",
      DEV_POSTGRES_PORT: "5432",
      DEV_SMTP_PORT: "25",
      DEV_MAILPIT_PORT: "8025",
      WSMP_DISABLE_DOTENV: "0",
      PREVIEW_RUNNING_ORIGIN: "https://prod.example.com",
    };
    const preview = {
      project: "ws-model-proxy-preview",
      database: "ws-model-proxy",
      origin: "http://localhost:4300",
      authSecret: "generated-auth-secret",
      providerKeyring: "generated-keyring",
      adminEmail: "preview-admin@example.com",
    };
    const merged: Record<string, string> = { ...hostile, ...previewEnv(preview) };
    for (const [key, value] of Object.entries(hostile)) assert.notEqual(merged[key], value, key);
    // The one deliberate pass-through: the address the platform chose.
    assert.equal(merged.PREVIEW_RUNNING_ORIGIN, preview.origin);
  });

  it("points database, mail and web at the preview's own loopback services", () => {
    const env = previewEnv({
      project: "ws-model-proxy-preview",
      database: "ws-model-proxy",
      origin: "http://localhost:4300",
      authSecret: "generated-auth-secret",
      providerKeyring: "generated-keyring",
      adminEmail: "preview-admin@example.com",
    });
    assert.equal(env.NODE_ENV, "development");
    assert.ok(env.DATABASE_URL.startsWith("postgresql://postgres:password@127.0.0.1:4302/"));
    assert.equal(env.SMTP_HOST, "127.0.0.1");
    assert.equal(env.SMTP_PORT, String(PREVIEW_PORTS.mailpitSmtp));
    assert.equal(env.SERVER_PORT, String(PREVIEW_PORTS.api));
    assert.equal(env.VITE_DEV_PORT, String(PREVIEW_PORTS.web));
    assert.equal(env.VITE_DEV_SERVER_URL, `http://127.0.0.1:${PREVIEW_PORTS.api}`);
    assert.equal(env.ADMIN_EMAIL, "preview-admin@example.com");
    assert.equal(env.SIGNUP_ENABLED, "false");
    // Postgres 18 needs the volume mounted above the data directory, in the
    // preview's own volume — the dev defaults stay untouched.
    assert.equal(env.DEV_POSTGRES_DATA_DIR, "/var/lib/postgresql");
    assert.equal(env.DEV_POSTGRES_VOLUME_NAME, "ws-model-proxy-preview_postgres");
    assert.equal(env.WSMP_DISABLE_DOTENV, "1");
    assert.equal(env.VITE_MOCK, "");
    assert.equal(env.OPENROUTER_API_KEY, "");
    assert.equal(env.ANTHROPIC_API_KEY, "");
  });
});

describe("previewOrigin", () => {
  it("defaults to this machine and accepts exactly one origin", () => {
    assert.equal(previewOrigin(undefined), "http://localhost:4300");
    assert.equal(previewOrigin("https://abc.previews.example/"), "https://abc.previews.example");
    for (const bad of ["abc.previews.example", "https://a.example/path", "ftp://a.example"]) {
      assert.throws(() => previewOrigin(bad), /PREVIEW_APP_ORIGIN/, bad);
    }
  });
});

describe("givenAccount", () => {
  it("takes the first account and never quotes a broken value", () => {
    assert.equal(givenAccount(undefined), null);
    const account = { email: "Admin@Example.com", password: "long-enough", role: "User" };
    assert.deepEqual(givenAccount(JSON.stringify([account])), {
      email: "admin@example.com",
      password: "long-enough",
    });
    for (const bad of [
      "hunter2",
      "[]",
      '[{"email":"a@example.com","password":"hunter2"}]',
      '[{"email":"a@example.com","password":"1234567"}]',
    ]) {
      assert.throws(
        () => givenAccount(bad),
        (error: Error) =>
          /SQUADRON_PREVIEW_ACCOUNTS/.test(error.message) && !error.message.includes("hunter2"),
        bad,
      );
    }
  });

  it("accepts exactly eight characters", () => {
    const account = { email: "a@example.com", password: "12345678" };
    assert.deepEqual(givenAccount(JSON.stringify([account])), {
      email: "a@example.com",
      password: "12345678",
    });
  });
});

describe("loadPreviewCredentials", () => {
  it("creates a private file once, reuses it, and never quotes a damaged one", () => {
    const dir = mkdtempSync(join(tmpdir(), "preview-"));
    try {
      const path = join(dir, "credentials.json");
      const first = loadPreviewCredentials(path);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.deepEqual(loadPreviewCredentials(path), first);
      assert.equal(first.adminEmail, "preview-admin@example.com");
      assert.equal(first.userEmail, "preview-user@example.com");
      assert.ok(first.sharedSignIn.length >= 8);
      assert.ok(first.authSecret.length >= 32);
      assert.match(first.providerKeyring, /^v1:[A-Za-z0-9+/]{43}=$/);
      writeFileSync(path, "not json at all");
      assert.throws(
        () => loadPreviewCredentials(path),
        (error: Error) => /damaged/.test(error.message) && !error.message.includes("not json"),
      );
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
