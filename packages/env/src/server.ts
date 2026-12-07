import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";
import { APP_NAME_MAX_LENGTH, normalizeAppNameInput } from "./app-name.js";
import { EnvConfigError } from "./config-error.js";
import { mcpOriginProblem } from "./mcp-origin.js";
import { env as sharedEnv, strictBooleanFlag } from "./shared.js";
import {
  TRANSCRIPTION_MAX_MULTIPART_BYTES_DEFAULT,
  TRANSCRIPTION_MAX_UPLOAD_BYTES_DEFAULT,
} from "./transcription-limits.js";
import { originUrl } from "./url.js";

// ---------------------------------------------------------------------------
// Full server environment.
//
// `extends: [sharedEnv]` merges in everything ./shared.ts already validated
// (database, SMTP, translation tooling) so server-side code keeps seeing a
// single `env` with every field. This module adds only the server-only
// variables and the startup guards that depend on them.
//
// Disjointness contract: no key declared here may also appear in
// ./shared.ts — `extends` merges, it does not allow overriding.
// ---------------------------------------------------------------------------

const TRUST_PROXY_HOPS_REQUIRED_MESSAGE =
  "TRUST_PROXY_HOPS is required in production: the number of reverse proxies in front of the app. " +
  "Use 1 behind one reverse proxy (Dokploy/Traefik, Caddy, nginx, a platform load balancer), " +
  "0 when clients connect to the app directly, or more for chained proxies " +
  "(e.g. 2 for Cloudflare in front of your reverse proxy).";

function trustProxyHops(production: boolean) {
  const hops = z
    .string({ error: TRUST_PROXY_HOPS_REQUIRED_MESSAGE })
    .trim()
    .regex(/^\d{1,2}$/, "TRUST_PROXY_HOPS must be a whole number of proxies (0, 1, 2, ...)")
    .transform(Number);
  // Unset reaches the schema as undefined (emptyStringAsUndefined covers "").
  return production ? hops : hops.default(0);
}

export const env = createEnv({
  extends: [sharedEnv],
  server: {
    // Optional process port override. Portless and production platforms inject
    // `PORT`; `SERVER_PORT` is only for raw local runs or container overrides.
    PORT: z.coerce.number().int().min(1).max(65_535).optional(),
    SERVER_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
    BETTER_AUTH_SECRET: z.string().min(32),
    BETTER_AUTH_SECRET_PREVIOUS: z.string().min(32).optional(),
    BETTER_AUTH_URL: originUrl("BETTER_AUTH_URL"),
    CORS_ORIGIN: originUrl("CORS_ORIGIN").optional(),
    // Deployment display name shared with the web app (page title, header, PWA
    // manifest) and used as the 2FA authenticator issuer label. Defaults to
    // "WS Model Proxy" when unset.
    VITE_APP_NAME: z.preprocess(
      normalizeAppNameInput,
      z.string().min(1).max(APP_NAME_MAX_LENGTH).optional(),
    ),
    SIGNUP_ENABLED: strictBooleanFlag(),
    // Automatic migration/pre-drop backups are opt-in, even when storage is mounted.
    BACKUP_ENABLED: strictBooleanFlag(),
    // On a fresh production database with public signup disabled, this is the
    // sole address that may create the bootstrap administrator. Transform it
    // into the exact database identity used by the auth hook, so case and
    // surrounding whitespace cannot create a second bootstrap account.
    ADMIN_EMAIL: z.string().trim().email().toLowerCase().optional(),
    // One multiplier for every built-in rate-limit budget (apps/server/src/rate-limit.ts).
    // Points scale, rounded, at least 1; windows and block durations do not.
    WMP_RATE_LIMIT_SCALE: z.coerce.number().min(0.1).max(100).default(1),
    SSR_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).default(60),
    /** Raw RelayRequest retention in days; the hourly retention sweep deletes older rows. */
    RELAY_REQUEST_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(14),
    // Number of reverse proxies between the internet and the app; the client
    // IP used as the anonymous rate-limit key is the X-Forwarded-For entry
    // this many hops from the right (0: the socket peer, header ignored). See
    // apps/server/src/client-ip.ts. Required in production, where guessing
    // would let clients pick their own key; 0 in development and test.
    TRUST_PROXY_HOPS: trustProxyHops(sharedEnv.NODE_ENV === "production"),
    // ---- Ephemeral media store (optional; Phase 1 multimodal asset plan).
    //
    // Upload is a DEPLOY CAPABILITY, not a soft UI toggle. It is only available
    // when MEDIA_STORAGE=local AND MEDIA_ROOT points at a writable absolute
    // path (see the startup guard below and isMediaConfigured() in
    // apps/server/src/media/config.ts). When off, upload endpoints return a
    // clear "media upload is not configured" error and clients fall back to
    // base64 / external URLs.
    //
    // No new signing secret: signed GET URLs derive their HMAC key from
    // BETTER_AUTH_SECRET via the `mediaSignedUrl` forwarder purpose.
    MEDIA_STORAGE: z.enum(["off", "local"]).default("off"),
    // Absolute path to the media object directory (e.g. a mounted Docker
    // volume like /var/lib/wmp/media). Required when MEDIA_STORAGE=local.
    MEDIA_ROOT: z.string().min(1).optional(),
    // Hard cap on a single upload. Independent of the global 10 MB / model-API
    // 32 MB request-body limits — the upload route mounts its own body limit.
    // Must stay below 2^31-1: MediaAsset.sizeBytes is a 32-bit Int column.
    MEDIA_MAX_UPLOAD_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(2 ** 31 - 1)
      .default(25 * 1024 * 1024),
    // Public origin used to build signed media URLs. Defaults to
    // BETTER_AUTH_URL (the app public origin) when unset.
    MEDIA_PUBLIC_BASE_URL: originUrl("MEDIA_PUBLIC_BASE_URL").optional(),
    // Per-user storage quota: the total bytes one user may hold in UNEXPIRED
    // media assets at once. Enforced in uploadMedia so BOTH the session upload
    // route and /v1/files inherit it; a sha256 dedup hit adds no new bytes and
    // is exempt. Default 512 MiB. Set 0 to disable the quota entirely.
    MEDIA_MAX_BYTES_PER_USER: z.coerce
      .number()
      .int()
      .min(0)
      .default(512 * 1024 * 1024),
    MODEL_API_TRANSCRIPTION_SPOOL_DIR: z.string().min(1).optional(),
    // Defaults fit a whole request (file + 1 MiB of fields and framing) under
    // the 100 MB (10^8 bytes) request-body cap of Cloudflare's Free and Pro
    // plans, so the client gets this server's JSON 413, not the edge's.
    MODEL_API_TRANSCRIPTION_MAX_UPLOAD_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(1024 * 1024 * 1024)
      .default(TRANSCRIPTION_MAX_UPLOAD_BYTES_DEFAULT),
    MODEL_API_TRANSCRIPTION_MAX_MULTIPART_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(1025 * 1024 * 1024)
      .default(TRANSCRIPTION_MAX_MULTIPART_BYTES_DEFAULT),
    MODEL_API_TRANSCRIPTION_MAX_SPOOL_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(1024 * 1024 * 1024),
    MODEL_API_TRANSCRIPTION_MAX_CONCURRENT_UPLOADS: z.coerce.number().int().positive().default(4),
    MODEL_API_TRANSCRIPTION_MIN_FREE_BYTES: z.coerce
      .number()
      .int()
      .min(0)
      .default(256 * 1024 * 1024),
    MODEL_API_TRANSCRIPTION_UPLOAD_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(15 * 60 * 1000),
    // Model API commit keepalive (apps/server/src/model-api/commit-keepalive.ts):
    // a prepared request with no response after this long is committed as 200
    // and kept alive (whitespace for JSON, SSE comments for streams) so an idle
    // timeout in front (Cloudflare 524 at ~100 s, nginx 60 s) cannot cut it.
    // 0 turns it off.
    MODEL_API_KEEPALIVE_AFTER_MS: z.coerce.number().int().min(0).max(600_000).default(30_000),
    // Kill switch for direct public-provider egress. On by default. Off stops
    // provider HTTP, hides `owner/pool:external` names, and answers them with
    // 403 external_providers_disabled; provider keys stay viewable, revocable,
    // and deletable. On does not send data by itself: a request must name
    // `owner/pool:external`, its token must allow external providers, and the
    // pool owner must enable fallback (and pay for grantees). Plain pool names
    // never leave the deployment. When on with no keyring, startup warns once
    // and does not log the key.
    WMP_PUBLIC_PROVIDER_EGRESS_ENABLED: strictBooleanFlag(true),
    // Kill switch for the MCP server and OAuth provider surface (jwt/mcp/cimd
    // plugins, /mcp, discovery, MCP login/consent). On by default. Set false
    // to omit those plugins and answer the MCP surface with real 404s. Human
    // grant listing/revocation stays available while disabled.
    WMP_MCP_ENABLED: strictBooleanFlag(true),
    // Offer the browser update of wsmp on Windows. Off until Windows releases are signed:
    // Defender can quarantine an unsigned wsmp.exe run as a scheduled task.
    WMP_AGENT_UPDATE_WINDOWS: strictBooleanFlag(false),
    // The build identifier the image was built with (the release workflow passes the git SHA).
    // A 40-hex value is this server's commit: the commit of the wsmp release it serves, so the
    // Nodes page can tell two builds of one version apart. Anything else is ignored here.
    BUILD_VERSION: z.string().optional(),
    // The full 40-character commit /install.sh builds the CLI from (`cargo install --rev`:
    // cargo fetches only a full hash directly). Set, /install.sh always builds from source.
    WMP_CLI_SOURCE_REV: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional(),
    // Where /install.sh downloads wsmp-<target>.tar.xz and sha256.sum from (checksum-verified
    // release binaries). Unset: the GitHub Release of this server's version once
    // CLI_RELEASE_BINARIES_BY_DEFAULT is flipped at release (apps/server/src/node-http.ts),
    // a source build of the preview branch before that. https only, and a plain URL: the
    // script embeds it in single quotes, so quotes, spaces and shell metacharacters are refused.
    WMP_CLI_RELEASE_BASE_URL: z
      .string()
      .regex(/^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~%+@-]+)*\/?$/)
      .transform((url) => url.replace(/\/+$/, ""))
      .optional(),
    // Mint-time policies; existing tokens are unaffected.
    WMP_AGENT_TOKEN_MAX_LIFETIME_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
    WMP_AGENT_TOKEN_ALLOW_NO_EXPIRY: strictBooleanFlag(true),
    WMP_PROVIDER_ALLOW_PRIVATE_NETWORKS: strictBooleanFlag(),
    // Browser terminals one user may have open at once, across all CLIs.
    // Supervised and operator terminals have their own limits.
    WMP_TERMINAL_USER_LIMIT: z.coerce.number().int().min(1).max(64).default(8),
    // Browser terminals open at once on one CLI, across all users. A backstop:
    // each CLI also applies its local `wsmp config set-max-terminals` value
    // (default 4), and the lowest limit wins.
    WMP_TERMINAL_CLI_LIMIT: z.coerce.number().int().min(1).max(64).default(4),
    WMP_PROVIDER_CREDENTIAL_ENCRYPTION_KEYS: z
      .string()
      .min(1)
      .refine(
        (value) =>
          value.split(",").every((entry) => {
            const separator = entry.indexOf(":");
            if (separator <= 0) return false;
            const version = entry.slice(0, separator);
            const encoded = entry.slice(separator + 1);
            return /^[A-Za-z0-9._-]{1,64}$/u.test(version) && /^[A-Za-z0-9+/]{43}=$/u.test(encoded);
          }),
        "must be a comma-separated version:base64-32-byte-key keyring",
      )
      .optional(),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});

// ---------------------------------------------------------------------------
// MCP origin guard — with MCP on, BETTER_AUTH_URL must be https or loopback
// http (./mcp-origin.ts). Checked here, before the auth module builds the MCP
// plugin, so the operator gets one actionable line instead of a TypeError.
// ---------------------------------------------------------------------------
const mcpProblem = mcpOriginProblem({
  mcpEnabled: env.WMP_MCP_ENABLED,
  betterAuthUrl: env.BETTER_AUTH_URL,
});
if (mcpProblem) throw new EnvConfigError(mcpProblem);

export const SIGNUP_ENABLED: boolean = env.SIGNUP_ENABLED;

/**
 * Canonical production bootstrap identity. The auth create hook persists this
 * exact value for an admitted bootstrap, before Prisma enforces @@unique(email).
 */
export const ADMIN_EMAIL: string | undefined = env.ADMIN_EMAIL;

// ---------------------------------------------------------------------------
// Media store guard — MEDIA_ROOT is required, and must be absolute, when the
// local backend is selected. Fail hard at startup so a half-configured volume
// is caught in staging/CI rather than at the first upload.
// ---------------------------------------------------------------------------
if (env.MEDIA_STORAGE === "local") {
  if (!env.MEDIA_ROOT) {
    throw new EnvConfigError(
      "[env] MEDIA_STORAGE=local requires MEDIA_ROOT to be set to an absolute path (e.g. /var/lib/wmp/media).",
    );
  }
  if (!isAbsolutePosixOrWin(env.MEDIA_ROOT)) {
    throw new EnvConfigError(`[env] MEDIA_ROOT must be an absolute path, got "${env.MEDIA_ROOT}".`);
  }
}

function isAbsolutePosixOrWin(p: string): boolean {
  // Avoid a node:path import in this browser-adjacent env module; check both
  // POSIX ("/…") and Windows ("C:\…" / "\\…") absolute forms.
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

// ---------------------------------------------------------------------------
// BETTER_AUTH_SECRET entropy check — catch weak/placeholder secrets early.
// ---------------------------------------------------------------------------
const WEAK_PLACEHOLDERS = [
  "changeme",
  "secret",
  "password",
  "your-secret-here",
  "replace-me",
  "placeholder",
];

function isWeakSecret(secret: string): string | null {
  // All-same-character strings (e.g. "aaaaaaaaaa…")
  if (new Set(secret).size === 1) {
    return "all characters are identical";
  }
  // Repeating hex-like patterns (e.g. "xxxxxxxx…", "00000000…")
  if (/^(.)\1+$/.test(secret) || /^(..)\1+$/.test(secret)) {
    return "repeating pattern detected";
  }
  // Known placeholder words (case-insensitive)
  const lower = secret.toLowerCase();
  for (const placeholder of WEAK_PLACEHOLDERS) {
    if (lower === placeholder || lower.includes(placeholder)) {
      return `contains placeholder word "${placeholder}"`;
    }
  }
  // Fewer than 10 distinct characters → low entropy
  if (new Set(secret).size < 10) {
    return `only ${new Set(secret).size} distinct characters (need at least 10)`;
  }
  return null;
}

const weakReason = isWeakSecret(env.BETTER_AUTH_SECRET);
if (weakReason) {
  const msg =
    `[env] BETTER_AUTH_SECRET is weak: ${weakReason}. ` +
    "Generate a strong secret with: pnpm generate:secret";
  if (env.NODE_ENV === "production") {
    throw new EnvConfigError(msg);
  }
  console.warn(msg);
}

// Only configured while rotating the password pepper.
if (env.BETTER_AUTH_SECRET_PREVIOUS) {
  if (env.BETTER_AUTH_SECRET_PREVIOUS === env.BETTER_AUTH_SECRET) {
    throw new EnvConfigError(
      "[env] BETTER_AUTH_SECRET_PREVIOUS must differ from BETTER_AUTH_SECRET; unset it or set the old secret",
    );
  }
  const previousWeakReason = isWeakSecret(env.BETTER_AUTH_SECRET_PREVIOUS);
  if (previousWeakReason) {
    const msg = `[env] BETTER_AUTH_SECRET_PREVIOUS is weak: ${previousWeakReason}. Use the old BETTER_AUTH_SECRET only while rotating; see docs/production-hardening.md § Password pepper.`;
    if (env.NODE_ENV === "production") throw new EnvConfigError(msg);
    console.warn(msg);
  }
}
