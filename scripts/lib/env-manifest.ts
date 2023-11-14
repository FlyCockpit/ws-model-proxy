/**
 * THE canonical description of every environment variable in this repo.
 *
 * Three things read this file:
 *   1. `pnpm generate:secrets`  — builds a ready-to-paste production env block.
 *   2. `pnpm env:sync`          — regenerates `.env.example` and `apps/web/.env.example`.
 *   3. `pnpm env:check`         — CI gate for schema ↔ manifest ↔ example drift.
 *
 * ADDING A NEW ENVIRONMENT VARIABLE
 *   1. Declare it in the right `packages/env/src/*.ts` schema.
 *   2. Add an entry to `ENV_VARS` below.
 *   3. Run `pnpm env:sync` and commit the regenerated `.env.example` files.
 *
 * Scoped to WS Model Proxy only — no CMS, S3, video, Redis, worker, native, or
 * VAPID/push variables.
 */

import {
  TRANSCRIPTION_MAX_MULTIPART_BYTES_DEFAULT,
  TRANSCRIPTION_MAX_UPLOAD_BYTES_DEFAULT,
} from "@ws-model-proxy/env/transcription-limits";

// ---------------------------------------------------------------------------
// Deploy targets
// ---------------------------------------------------------------------------

export const DEPLOY_TARGETS = [
  {
    id: "render",
    label: "Render",
    doc: "README.md",
    injects: ["DATABASE_URL", "PORT"],
    note: "Render injects DATABASE_URL from managed Postgres and sets PORT. Leave both out of the env block you paste if the platform provides them.",
    alsoMints: ["BETTER_AUTH_SECRET"],
  },
  {
    id: "railway",
    label: "Railway",
    doc: "README.md",
    injects: ["DATABASE_URL", "PORT"],
    note: "Railway sets PORT; wire DATABASE_URL as a service reference to Postgres.",
  },
  {
    id: "vps",
    label: "VPS / Docker",
    doc: "README.md",
    injects: [],
    note: "You own Postgres, so you supply DATABASE_URL.",
  },
  {
    id: "azure",
    label: "Azure Container Apps",
    doc: "README.md",
    injects: [],
    note: "Supply DATABASE_URL from Azure Database for PostgreSQL.",
  },
  {
    id: "other",
    label: "Other / not sure",
    doc: "README.md",
    injects: [],
    note: "Prompting for every non-defaulted variable. Delete anything your platform injects for you.",
  },
] as const;

export type DeployTargetId = (typeof DEPLOY_TARGETS)[number]["id"];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EnvFile = "root" | "web" | "native";

interface EnvGroup {
  id: string;
  title: string;
  file?: EnvFile;
  always?: boolean;
  prompt?: string;
  default?: boolean;
  tuning?: boolean;
  requiredWhen?: { key: string; equals: string; because: string };
  reuseFromEnv?: boolean;
  comment?: string[];
}

export interface EnvVar {
  key: string;
  group: string;
  source: "generate" | "prompt" | "confirm" | "enable" | "default" | "manual";
  generator?: "secret32" | "keyring" | "vapid-public" | "vapid-private";
  default?: string;
  defaultFrom?: "schema" | "app";
  choices?: Array<{ value: string; label?: string; description?: string }>;
  format?: "origin" | "push-subject" | "count";
  reusable?: boolean;
  blueprintExempt?: boolean;
  omittable?: boolean;
  required?: boolean;
  prompt?: string;
  confirmDefault?: boolean;
  hint?: string;
  example?: string;
  exampleSet?: boolean;
  secret?: boolean;
  file?: EnvFile;
  inSchema?: boolean;
  comment?: string[];
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

export const ENV_GROUPS: EnvGroup[] = [
  {
    id: "core",
    title: "Datastore",
    always: true,
  },
  {
    id: "runtime",
    title: "Runtime + migrations",
    always: true,
    comment: [
      "The server applies pending migrations at container start (MIGRATE_ON_START,",
      "default true); a database already up to date costs one query.",
    ],
  },
  {
    id: "auth",
    title: "Auth",
    always: true,
  },
  {
    id: "admin",
    title: "Signup",
    always: true,
  },
  {
    id: "smtp",
    reuseFromEnv: true,
    title: "Email (SMTP)",
    prompt: "Configure outgoing email (SMTP)?",
    default: false,
    comment: [
      "OPTIONAL. Without SMTP the app is fully usable: email/password auth",
      "works and verification is not required. With SMTP configured, the",
      "server requires email verification and sends verification/reset/2FA mail.",
      "Local sink: docker run -d -p 1025:1025 -p 8025:8025 axllent/mailpit",
    ],
  },
  {
    id: "translation",
    reuseFromEnv: true,
    title: "Translation provider (i18n tooling)",
    prompt: "Configure locale-bundle translation API keys?",
    default: false,
    comment: ["Optional. Used only by `pnpm i18n:translate`. The app boots without these."],
  },
  {
    id: "media",
    reuseFromEnv: true,
    title: "Ephemeral media store",
    prompt: "Configure the ephemeral media store (image/audio/video uploads)?",
    default: false,
    comment: [
      "OPTIONAL. Upload is a DEPLOY CAPABILITY, not a UI toggle: it turns on only",
      "when MEDIA_STORAGE=local AND MEDIA_ROOT is a writable absolute path (mount",
      "a Docker volume there). When off, upload endpoints return a clear",
      '"media upload is not configured" error and clients fall back to base64 /',
      "external URLs. Signed GET URLs derive their HMAC key from",
      "BETTER_AUTH_SECRET — there is no separate media signing secret.",
    ],
  },
  {
    id: "ratelimit",
    title: "Rate limiting",
    tuning: true,
    comment: ["Optional tuning. The built-in limits live in apps/server/src/rate-limit.ts."],
  },
  {
    id: "ssr",
    title: "SSR cache",
    tuning: true,
    comment: ["Anonymous SSR HTML cache for public locale pages."],
  },
  {
    id: "retention",
    title: "Metrics retention",
    tuning: true,
    comment: [
      "Raw per-request relay metadata retention. Aggregated usage rollups are kept",
      "separately (per-minute for 30 days, hourly for 13 months).",
    ],
  },
  {
    id: "web",
    title: "Web app (build-time, public)",
    file: "web",
    always: true,
    comment: ["BUILD-TIME client vars — inlined into the browser bundle. Never put a secret here."],
  },
];

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

export const ENV_VARS: EnvVar[] = [
  // --- core ----------------------------------------------------------------
  {
    key: "DATABASE_URL",
    group: "core",
    source: "prompt",
    required: true,
    omittable: true,
    secret: true,
    prompt: "PostgreSQL connection string",
    hint: "e.g. postgresql://user:password@host:5432/dbname — or leave blank if the platform injects it",
    example: "postgresql://postgres:password@localhost:5432/ws-model-proxy",
    exampleSet: true,
  },

  {
    key: "DATABASE_POOL_MAX",
    group: "core",
    source: "default",
    default: "10",
    example: "10",
    comment: [
      "Request pool size (minimum 3); reserves room for password writes and nested revocation.",
    ],
  },

  // --- runtime -------------------------------------------------------------
  {
    key: "NODE_ENV",
    group: "runtime",
    source: "default",
    default: "development",
    choices: [{ value: "production" }, { value: "development" }, { value: "test" }],
    example: "production",
    comment: [
      "Set to `production` on every deployed environment. Weak BETTER_AUTH_SECRET",
      "escalates from a warning to a hard boot failure when this is `production`.",
    ],
  },
  {
    key: "MIGRATE_ON_START",
    group: "runtime",
    source: "default",
    default: "true",
    inSchema: false,
    choices: [{ value: "true" }, { value: "false" }],
    example: "true",
    comment: [
      "Read by scripts/docker-entrypoint.sh, not the Zod schemas. Default: true",
      "for the server command, false for every other command (it then waits,",
      "read-only, up to 300 s for migrations to be applied). Container platforms",
      "that run the image's `migrate` command as a one-shot job before rollout set",
      "false. Replaces APPLY_SCHEMA (0.4.x), still accepted during 1.x with a",
      "warning: off → false, safe → true; dangerous is refused.",
    ],
  },
  {
    key: "BACKUP_ENABLED",
    group: "runtime",
    source: "default",
    default: "false",
    choices: [{ value: "false" }, { value: "true" }],
    comment: [
      "Automatic pre-migration and pre-drop backups are OFF by default; migrations proceed without them.",
      "Set true and mount a writable /backups volume and/or configure BACKUP_S3_* to enable them.",
      "With true and neither destination, migrations refuse to run instead of skipping the backup.",
      "Daily backups separately require the optional backup-schedule service with BACKUP_SCHEDULE=daily.",
      "Explicit backup and restore commands remain available regardless of this flag.",
    ],
  },
  {
    key: "PORT",
    group: "runtime",
    blueprintExempt: true,
    source: "default",
    comment: ["Injected by most platforms. Leave unset unless you run the container by hand."],
  },
  {
    key: "SERVER_PORT",
    group: "runtime",
    blueprintExempt: true,
    source: "default",
    default: "3000",
    defaultFrom: "app",
    comment: [
      "Raw local runs (`pnpm dev:raw`) and container overrides only. Leave unset",
      "for the default portless dev flow.",
    ],
  },
  {
    key: "BUILD_VERSION",
    group: "runtime",
    source: "manual",
    comment: [
      "Build identifier (e.g. the git SHA) baked into the web bundle as",
      "`__APP_VERSION__`. Read at build time by apps/web/vite.config.ts and the",
      "Dockerfile ARG. Unset falls back to `git rev-parse`, then to a random",
      "per-build id. At runtime, a 40-hex value is the server's commit: the Nodes",
      "page marks a node outdated when its wsmp was built from another commit.",
    ],
  },
  {
    key: "MODEL_API_TRANSCRIPTION_SPOOL_DIR",
    group: "runtime",
    source: "default",
    omittable: true,
    comment: [
      "Private temporary storage for replayable transcription uploads. Defaults to the OS temp directory.",
    ],
  },
  {
    key: "MODEL_API_TRANSCRIPTION_MAX_UPLOAD_BYTES",
    group: "runtime",
    source: "default",
    default: String(TRANSCRIPTION_MAX_UPLOAD_BYTES_DEFAULT),
    comment: [
      `Deployment ceiling for one transcription/translation audio file (${TRANSCRIPTION_MAX_UPLOAD_BYTES_DEFAULT / (1024 * 1024)} MiB); the admin`,
      "attachment limit (25 MiB by default) and pool/model limits can only narrow it.",
      "The defaults keep the whole request under the 100 MB body cap of Cloudflare's",
      "Free and Pro plans; raise both caps only when no such proxy sits in front.",
    ],
  },
  {
    key: "MODEL_API_TRANSCRIPTION_MAX_MULTIPART_BYTES",
    group: "runtime",
    source: "default",
    default: String(TRANSCRIPTION_MAX_MULTIPART_BYTES_DEFAULT),
    comment: [
      "Raw multipart cap including file data, fields, boundaries, and headers; immutable hard cap 1074790400.",
      `Default: the file cap plus 1 MiB of overhead (${TRANSCRIPTION_MAX_MULTIPART_BYTES_DEFAULT / (1024 * 1024)} MiB total, ${TRANSCRIPTION_MAX_MULTIPART_BYTES_DEFAULT} bytes).`,
    ],
  },
  {
    key: "MODEL_API_TRANSCRIPTION_MAX_SPOOL_BYTES",
    group: "runtime",
    source: "default",
    default: "1073741824",
  },
  {
    key: "MODEL_API_TRANSCRIPTION_MAX_CONCURRENT_UPLOADS",
    group: "runtime",
    source: "default",
    default: "4",
  },
  {
    key: "MODEL_API_TRANSCRIPTION_MIN_FREE_BYTES",
    group: "runtime",
    source: "default",
    default: "268435456",
  },
  {
    key: "MODEL_API_TRANSCRIPTION_UPLOAD_TIMEOUT_MS",
    group: "runtime",
    source: "default",
    default: "900000",
  },
  {
    key: "MODEL_API_KEEPALIVE_AFTER_MS",
    group: "runtime",
    source: "default",
    default: "30000",
    comment: [
      "A model API request with no response after this many milliseconds is",
      "committed as 200 and kept alive (whitespace before JSON, SSE comments in",
      "streams), so a proxy idle timeout (Cloudflare 524 after ~100 s, nginx 60 s)",
      "cannot cut a slow model. Later errors are written in the body with",
      "error.status. 0 turns it off; a request can opt out with `x-wsmp-keepalive: off`.",
    ],
  },
  {
    key: "WMP_PUBLIC_PROVIDER_EGRESS_ENABLED",
    group: "runtime",
    source: "default",
    default: "true",
    comment: [
      "Kill switch for direct public-provider egress. On by default.",
      "Off stops provider HTTP and hides owner/pool:external names. On does not send data by itself: a request must name owner/pool:external, its token must allow external providers, and the pool owner must allow it.",
      "When on with no keyring, startup warns once and does not log the key.",
    ],
  },
  {
    key: "WMP_MCP_ENABLED",
    group: "runtime",
    source: "default",
    default: "true",
    comment: [
      "Kill switch for the MCP server and OAuth provider surface (jwt/mcp/cimd",
      "plugins, /mcp, discovery, MCP login/consent). On by default. Set false to",
      "omit those plugins. Human grant listing/revocation stays available while disabled.",
      "While on, BETTER_AUTH_URL must be https (plain http only on localhost, [::1], 127.x.x.x).",
    ],
  },
  {
    key: "WMP_AGENT_UPDATE_WINDOWS",
    group: "runtime",
    source: "default",
    default: "false",
    comment: [
      "Offer the browser update of wsmp on Windows nodes. Off by default until Windows releases",
      "are signed: Microsoft Defender can quarantine an unsigned wsmp.exe that runs as a",
      "scheduled task. Linux and macOS nodes are offered it regardless.",
    ],
  },
  {
    key: "WMP_CLI_SOURCE_REV",
    group: "runtime",
    source: "manual",
    example: "0123456789abcdef0123456789abcdef01234567",
    comment: [
      "Optional. The full 40-character commit /install.sh builds the wsmp CLI from (cargo install",
      "--rev). Set, nodes always build that commit from source (Rust 1.89+ and a C toolchain),",
      "whatever WMP_CLI_RELEASE_BASE_URL says. Released versions do not need it.",
    ],
  },
  {
    key: "WMP_CLI_RELEASE_BASE_URL",
    group: "runtime",
    source: "manual",
    example: "https://github.com/FlyCockpit/ws-model-proxy/releases/download/v1.0.0",
    comment: [
      "Optional. Where /install.sh downloads wsmp-<target>.tar.xz and sha256.sum (https only) and",
      "installs the checksum-verified binary. Unset: the GitHub Release of the server's version.",
      "Ignored when WMP_CLI_SOURCE_REV is set.",
    ],
  },
  {
    key: "WMP_AGENT_TOKEN_MAX_LIFETIME_DAYS",
    group: "runtime",
    source: "default",
    default: "90",
    comment: [
      "Maximum lifetime of newly minted agent tokens in days (1-3650). Existing tokens are unaffected.",
    ],
  },
  {
    key: "WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY",
    group: "runtime",
    source: "default",
    default: "true",
    comment: [
      "Allow no-expiry (unlimited-lifetime) agent tokens. The product default is 90 days.",
      "Turn off to require an expiry within WMP_AGENT_TOKEN_MAX_LIFETIME_DAYS on new tokens and to",
      "refuse existing no-expiry tokens (kept, shown as blocked by policy) until turned back on.",
    ],
  },
  {
    key: "WMP_PROVIDER_ALLOW_PRIVATE_NETWORKS",
    group: "runtime",
    source: "default",
    default: "false",
    comment: [
      "Explicit deployment policy allowing private/loopback provider URLs. HTTPS public endpoints remain the default.",
    ],
  },
  {
    key: "WMP_TERMINAL_USER_LIMIT",
    group: "runtime",
    source: "default",
    default: "8",
    comment: [
      "Browser terminals one user may have open at once, across all CLIs (1-64).",
      "Supervised command and operator terminals have their own limits and do not count.",
    ],
  },
  {
    key: "WMP_TERMINAL_CLI_LIMIT",
    group: "runtime",
    source: "default",
    default: "4",
    comment: [
      "Browser terminals open at once on one CLI, across all users (1-64). A backstop:",
      "each CLI also applies its own `wsmp config set-max-terminals` (default 4); the lowest limit wins.",
    ],
  },
  {
    key: "WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS",
    group: "runtime",
    source: "generate",
    generator: "keyring",
    secret: true,
    comment: [
      "Provider credential AES-256-GCM keyring: active-version:base64-32-byte-key,old-version:base64-32-byte-key.",
      "The first key encrypts new/rotated records; remaining keys are decrypt-only. Never log this value.",
    ],
  },

  // --- auth ----------------------------------------------------------------
  {
    key: "BETTER_AUTH_SECRET",
    group: "auth",
    source: "generate",
    generator: "secret32",
    required: true,
    secret: true,
    comment: [
      "REQUIRED, minimum 32 characters. Rotating this invalidates every session",
      "and purpose-specific HMAC credentials derived from it (model API tokens,",
      "CLI tokens, device credentials, sticky-routing digests).",
      "Rotation also requires BETTER_AUTH_SECRET_PREVIOUS; see docs/production-hardening.md.",
      "",
      "Local: filled by `pnpm setup:app`, or `pnpm generate:secret`.",
      "Production: prefer `pnpm generate:secrets`.",
    ],
  },
  {
    key: "BETTER_AUTH_SECRET_PREVIOUS",
    group: "auth",
    source: "manual",
    secret: true,
    comment: [
      "Old BETTER_AUTH_SECRET, set only during password pepper rotation. See docs/production-hardening.md.",
    ],
  },
  {
    key: "BETTER_AUTH_URL",
    format: "origin",
    group: "auth",
    source: "prompt",
    required: true,
    prompt: "Public app origin (auth callbacks and SEO)",
    hint: "Origin only — no path, query, hash, or credentials. e.g. https://proxy.example.com",
    example: "https://ws-model-proxy.localhost",
    exampleSet: true,
  },
  {
    key: "CORS_ORIGIN",
    format: "origin",
    group: "auth",
    source: "manual",
    example: "https://app.example.com",
    comment: [
      "Optional. Set ONLY when the browser app runs on a different origin than",
      "the API. Leave unset for the default same-origin Docker deploy.",
    ],
  },
  {
    key: "TRUST_PROXY_HOPS",
    group: "auth",
    source: "prompt",
    required: true,
    format: "count",
    prompt: "Reverse proxies in front of the app (TRUST_PROXY_HOPS)",
    hint: "1 behind one reverse proxy (Dokploy/Traefik, Caddy, nginx) or a platform ingress that appends one entry; 0 if clients connect directly; 2 for Cloudflare in front of your proxy",
    example: "1",
    comment: [
      "REQUIRED in production (the server refuses to start without it); defaults",
      "to 0 in development and test. The number of reverse proxies between the",
      "internet and the app; the client IP (anonymous rate-limit key) is the",
      "X-Forwarded-For entry this many hops from the right. 1 behind one reverse",
      "proxy (Dokploy/Traefik, Caddy, nginx); 0 when clients connect directly",
      "(X-Forwarded-For ignored); more for chained proxies (2 for Cloudflare in",
      "front of your proxy). Too high lets clients forge their IP; too low makes",
      "all clients share the proxy's rate-limit bucket.",
    ],
  },

  // --- admin / signup ------------------------------------------------------
  {
    key: "SIGNUP_ENABLED",
    group: "admin",
    source: "confirm",
    confirmDefault: false,
    prompt: "Enable public signup",
    hint: "When disabled, production bootstrap requires ADMIN_EMAIL; development and test allow the first user to become admin.",
    default: "false",
    example: "false",
    comment: [
      "DISABLED by default. In development/test, the first signup on an empty",
      "instance becomes admin. In production with this false, set ADMIN_EMAIL",
      "before first use; only that owner may bootstrap an admin. SMTP is NOT",
      "required for signup — without SMTP, accounts are marked verified at create.",
    ],
  },
  {
    key: "ADMIN_EMAIL",
    group: "admin",
    source: "prompt",
    prompt: "Production bootstrap admin email (blank when public signup is enabled)",
    hint: "Required for a fresh production database when public signup is disabled.",
    example: "operator@example.com",
    comment: [
      "Canonical owner email for the first production admin when SIGNUP_ENABLED=false.",
      "Matching is case-insensitive and whitespace is ignored; one address is permitted.",
      "Required before a fresh production database can bootstrap an admin.",
    ],
  },

  // --- smtp ----------------------------------------------------------------
  {
    key: "SMTP_HOST",
    group: "smtp",
    source: "prompt",
    required: true,
    prompt: "SMTP host",
    hint: "e.g. smtp.resend.com, email-smtp.us-east-1.amazonaws.com, localhost for mailpit",
    example: "localhost",
  },
  {
    key: "SMTP_PORT",
    group: "smtp",
    source: "prompt",
    required: true,
    prompt: "SMTP port",
    hint: "587 STARTTLS, 465 implicit TLS, 1025 local mailpit",
    example: "1025",
  },
  {
    key: "SMTP_USER",
    group: "smtp",
    source: "prompt",
    prompt: "SMTP username (blank if not required)",
    example: "",
  },
  {
    key: "SMTP_PASS",
    group: "smtp",
    source: "prompt",
    secret: true,
    prompt: "SMTP password / API key (blank if not required)",
    example: "",
  },
  {
    key: "SMTP_FROM",
    group: "smtp",
    source: "prompt",
    required: true,
    reusable: false,
    prompt: "From: address for outgoing mail",
    hint: 'e.g. "WS Model Proxy <no-reply@yourdomain.com>"',
    example: "noreply@example.com",
  },

  // --- translation ---------------------------------------------------------
  {
    key: "TRANSLATION_PROVIDER",
    group: "translation",
    source: "default",
    default: "openrouter",
    choices: [{ value: "openrouter" }, { value: "anthropic" }],
    example: "openrouter",
  },
  {
    key: "TRANSLATION_MODEL",
    group: "translation",
    source: "manual",
    example: "anthropic/claude-haiku-4-5",
    comment: ["Optional model override for the chosen provider."],
  },
  {
    key: "OPENROUTER_API_KEY",
    group: "translation",
    source: "prompt",
    secret: true,
    prompt: "OpenRouter API key (blank if using Anthropic only)",
    example: "",
  },
  {
    key: "ANTHROPIC_API_KEY",
    group: "translation",
    source: "prompt",
    secret: true,
    prompt: "Anthropic API key (blank if using OpenRouter only)",
    example: "",
  },
  {
    key: "PUBLIC_APP_URL",
    format: "origin",
    group: "translation",
    source: "manual",
    example: "https://ws-model-proxy.example.com",
    comment: ["Optional public origin metadata for some translation providers."],
  },

  // --- media ---------------------------------------------------------------
  {
    key: "MEDIA_STORAGE",
    group: "media",
    source: "default",
    default: "off",
    choices: [{ value: "off" }, { value: "local" }],
    example: "local",
    comment: [
      "off | local (future: s3). `local` requires MEDIA_ROOT below. Leave `off`",
      "to disable uploads entirely.",
    ],
  },
  {
    key: "MEDIA_ROOT",
    group: "media",
    source: "prompt",
    required: true,
    prompt: "Absolute path for the media object directory",
    hint: "Must be absolute and writable, e.g. a mounted volume: /var/lib/wmp/media",
    example: "/var/lib/wmp/media",
  },
  {
    key: "MEDIA_MAX_UPLOAD_BYTES",
    group: "media",
    source: "default",
    default: "26214400",
    example: "26214400",
    comment: [
      "Hard per-upload byte cap (default 25 MiB). The upload route enforces its",
      "own body limit at this size, independent of the global 10 MB limiter.",
    ],
  },
  {
    key: "MEDIA_PUBLIC_BASE_URL",
    format: "origin",
    group: "media",
    source: "manual",
    example: "https://proxy.example.com",
    comment: [
      "Public origin used to build signed media URLs. Defaults to BETTER_AUTH_URL",
      "when unset. Set only if media is served from a different origin.",
    ],
  },
  {
    key: "MEDIA_MAX_BYTES_PER_USER",
    group: "media",
    source: "default",
    default: "536870912",
    example: "536870912",
    comment: [
      "Per-user storage quota: total bytes one user may hold in unexpired media",
      "assets (default 512 MiB). A sha256 dedup hit adds no new bytes and is",
      "exempt. Set 0 to disable the quota.",
    ],
  },

  // --- rate limit tuning ---------------------------------------------------
  {
    key: "WMP_RATE_LIMIT_SCALE",
    group: "ratelimit",
    source: "default",
    default: "1",
    comment: [
      "Multiplies every built-in rate-limit budget (0.1-100); windows stay fixed.",
      "Per-recipient email and failed-password caps are always on (at least 1).",
    ],
  },

  // --- ssr -----------------------------------------------------------------
  {
    key: "SSR_CACHE_TTL_SECONDS",
    group: "ssr",
    source: "default",
    default: "60",
    comment: ["Anonymous SSR HTML cache TTL for public pages. 0 disables."],
  },
  {
    key: "RELAY_REQUEST_RETENTION_DAYS",
    group: "retention",
    source: "default",
    default: "14",
    comment: [
      "Days to keep raw RelayRequest rows (and their execution events) before the hourly sweep deletes them.",
    ],
  },

  // --- web -----------------------------------------------------------------
  {
    key: "VITE_APP_NAME",
    group: "web",
    file: "web",
    source: "default",
    default: "WS Model Proxy",
    defaultFrom: "app",
    example: "WS Model Proxy",
    comment: ["Used in the app shell title/header and as the 2FA authenticator issuer label."],
  },
  {
    key: "VITE_SERVER_URL",
    group: "web",
    file: "web",
    source: "manual",
    example: "http://localhost:3000",
    comment: [
      "API origin. Defaults to window.location.origin at runtime — leave unset",
      "for the portless/Vite proxy flow.",
    ],
  },
  {
    key: "VITE_DEV_PORT",
    group: "web",
    file: "web",
    source: "manual",
    example: "3001",
    comment: ["Raw dev-server knobs. Leave unset with portless."],
  },
  {
    key: "VITE_DEV_SERVER_URL",
    group: "web",
    file: "web",
    source: "manual",
    example: "http://localhost:3000",
  },
  {
    key: "VITE_DEVTOOLS",
    group: "web",
    file: "web",
    source: "manual",
    example: "1",
    comment: [
      "Opt-in developer tooling: set to 1 in dev to render the TanStack",
      "router/query devtools. Never set it in a production environment.",
    ],
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function groupsForFile(file: EnvFile): EnvGroup[] {
  return ENV_GROUPS.filter((g) => (g.file ?? "root") === file);
}

export function varsInGroup(groupId: string): EnvVar[] {
  return ENV_VARS.filter((v) => v.group === groupId);
}
