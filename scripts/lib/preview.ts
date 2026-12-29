/**
 * What the full preview (`pnpm preview:start`, scripts/preview-start.ts) runs
 * with: its ports, its environment, its address and its generated secrets.
 *
 * Nothing here reaches outside this machine: the database, the app server and
 * the mailbox are the preview's own, and every value that decides where the app
 * connects is exported over whatever the shell or a root `.env` carries.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { generateProviderCredentialKeyring } from "./provider-credential-keyring.ts";

/** Ports the preview owns. The web port serves the app; the API is proxied behind it. */
export const PREVIEW_PORTS = {
  web: 4300,
  api: 4301,
  postgres: 4302,
  mailpitSmtp: 4306,
  mailpitUi: 4307,
} as const;

export type PreviewCredentials = {
  adminEmail: string;
  /** The one sign-in phrase both preview accounts use. */
  sharedSignIn: string;
  userEmail: string;
  authSecret: string;
  providerKeyring: string;
};

export const PREVIEW_ADMIN_EMAIL = "preview-admin@example.com";
export const PREVIEW_USER_EMAIL = "preview-user@example.com";

/** The address people open: PREVIEW_APP_ORIGIN, or this machine's web port. */
export function previewOrigin(value: string | undefined): string {
  if (!value) return `http://localhost:${PREVIEW_PORTS.web}`;
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:$/.test(url.protocol) || `${url.origin}/` !== url.href) {
    throw new Error("PREVIEW_APP_ORIGIN must be an address like https://abc.previews.example");
  }
  return url.origin;
}

/**
 * Every value that decides where the preview connects, who can sign in, and
 * what the app must never do. They are exported over the shell's values, and
 * dotenv never replaces an exported value, so neither the shell nor a root
 * `.env` can redirect the preview. An empty value counts as unset
 * (`emptyStringAsUndefined` in packages/env).
 */
export function previewEnv(preview: {
  project: string;
  database: string;
  origin: string;
  authSecret: string;
  providerKeyring: string;
  adminEmail: string;
}) {
  const api = `http://127.0.0.1:${PREVIEW_PORTS.api}`;
  return {
    NODE_ENV: "development",
    // Turns the preview parts of apps/web/vite.config.ts on. Not PREVIEW_APP_ORIGIN:
    // that one can stay set in a shell where `pnpm dev` runs later.
    PREVIEW_RUNNING_ORIGIN: preview.origin,

    // docker-compose.dev.yml; DEV_SERVICES_NAME also names the compose project.
    DEV_SERVICES_NAME: preview.project,
    DEV_POSTGRES_PASSWORD: "password",
    // Postgres 18 refuses a mount at /var/lib/postgresql/data, so the preview
    // mounts the volume above it (data lands in a versioned subdirectory) and
    // names its own volume. Both keys are new to the hostile set below so a
    // caller's shell cannot point the preview at the dev volume.
    DEV_POSTGRES_DATA_DIR: "/var/lib/postgresql",
    DEV_POSTGRES_VOLUME_NAME: "ws-model-proxy-preview_postgres",
    DEV_POSTGRES_PORT: String(PREVIEW_PORTS.postgres),
    DEV_SMTP_PORT: String(PREVIEW_PORTS.mailpitSmtp),
    DEV_MAILPIT_PORT: String(PREVIEW_PORTS.mailpitUi),

    // scripts/assert-local-database.sh — the preview's own Postgres port and
    // this checkout's exact database name. No escape hatch: if the guard
    // refuses, the preview must not start.
    EXPECTED_PORT: String(PREVIEW_PORTS.postgres),
    EXPECTED_DB: "",
    ASSERT_LOCAL_DB_ESCAPE: "",
    ALLOW_NONLOCAL_DB_SEED: "",
    ALLOW_NONLOCAL_DB_MIGRATE_APPLY: "",

    DATABASE_URL: `postgresql://postgres:password@127.0.0.1:${PREVIEW_PORTS.postgres}/${preview.database}`,

    // Sign-in and web origins.
    BETTER_AUTH_URL: preview.origin,
    BETTER_AUTH_SECRET: preview.authSecret,
    BETTER_AUTH_SECRET_PREVIOUS: "",
    CORS_ORIGIN: "",
    PUBLIC_APP_URL: "",
    SIGNUP_ENABLED: "false",
    ADMIN_EMAIL: preview.adminEmail,
    // Sample mail reaches the preview's mailbox only.
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(PREVIEW_PORTS.mailpitSmtp),
    SMTP_USER: "",
    SMTP_PASS: "",
    SMTP_FROM: "WS Model Proxy <no-reply@example.com>",

    // No outside or paid calls: no provider key, no translation key.
    OPENROUTER_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    // Provider credentials stored through the app stay sealed like in production.
    WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS: preview.providerKeyring,

    // The API server answers on its own port; the web app reaches it through
    // the vite proxy on the web port, WebSockets included.
    SERVER_PORT: String(PREVIEW_PORTS.api),
    PORT: "",
    VITE_DEV_PORT: String(PREVIEW_PORTS.web),
    VITE_DEV_SERVER_URL: api,
    VITE_MOCK: "",
    VITE_SERVER_URL: "",

    MEDIA_STORAGE: "",
    BACKUP_ENABLED: "false",

    // The preview exports its whole environment itself; a root `.env` must not
    // fill in what it left empty (packages/env/src/load-dotenv.ts).
    WSMP_DISABLE_DOTENV: "1",
  };
}

/**
 * The sign-in a preview platform chose, so it can show it next to the link: the
 * first entry of SQUADRON_PREVIEW_ACCOUNTS, `[{"email":"…","password":"…"}]`.
 * Both preview accounts sign in with it.
 */
export function givenAccount(
  value: string | undefined,
): { email: string; password: string } | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = null;
  }
  const first = Array.isArray(parsed)
    ? (parsed[0] as { email?: string; password?: string } | undefined)
    : undefined;
  if (!first?.email || !first.password || first.password.length < 8) {
    throw new Error(
      "SQUADRON_PREVIEW_ACCOUNTS needs an email and a password of 8 characters or more.",
    );
  }
  // Only these two: a role (or any other field) in the entry must not leak in.
  return { email: first.email.toLowerCase(), password: first.password };
}

/** 18 bytes ≈ 24 url-safe characters, far beyond the 8-character minimum. */
function generatedSignIn(): string {
  return randomBytes(18).toString("base64url");
}

/** 32 bytes hex: exactly what the BETTER_AUTH_SECRET schema requires. */
function generatedAuthSecret(): string {
  return randomBytes(32).toString("hex");
}

/**
 * The preview's own secrets, generated once and reused across starts: stored
 * sign-ins are sealed with the auth secret and provider credentials with the
 * keyring, so a fresh secret on every start would lock everything out.
 */
function createCredentials(
  adminEmail: string,
  userEmail: string,
  authSecret: string,
  providerKeyring: string,
): PreviewCredentials {
  return {
    adminEmail,
    userEmail,
    sharedSignIn: generatedSignIn(),
    authSecret,
    providerKeyring,
  };
}

/**
 * Read the credentials file, or create it private (mode 0600, gitignored). A
 * damaged file is refused without quoting its contents.
 */
export function loadPreviewCredentials(path: string): PreviewCredentials {
  if (existsSync(path)) {
    try {
      const saved = JSON.parse(readFileSync(path, "utf8")) as Partial<PreviewCredentials>;
      if (saved.sharedSignIn && saved.authSecret && saved.providerKeyring) {
        return {
          adminEmail: saved.adminEmail || PREVIEW_ADMIN_EMAIL,
          userEmail: saved.userEmail || PREVIEW_USER_EMAIL,
          sharedSignIn: saved.sharedSignIn,
          authSecret: saved.authSecret,
          providerKeyring: saved.providerKeyring,
        };
      }
    } catch {
      // Not the parser's message: it quotes the file.
    }
    throw new Error(`${path} is damaged. Delete it and the preview's data, then start again.`);
  }
  const created = createCredentials(
    PREVIEW_ADMIN_EMAIL,
    PREVIEW_USER_EMAIL,
    generatedAuthSecret(),
    generateProviderCredentialKeyring(),
  );
  writeFileSync(path, `${JSON.stringify(created, null, 2)}\n`, { mode: 0o600 });
  return created;
}
