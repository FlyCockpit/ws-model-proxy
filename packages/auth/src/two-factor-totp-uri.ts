import { DEFAULT_APP_NAME, resolveAppName } from "@ws-model-proxy/env/app-name";
import { isAPIError } from "better-auth/api";

/** Public 512px PNG app icon served by the web app. */
export const TWO_FACTOR_LOGO_PATH = "/pwa-512x512.png";

const TWO_FACTOR_TOTP_URI_PATHS = new Set(["/two-factor/enable", "/two-factor/get-totp-uri"]);

// Key URI format forbids colons in the issuer label prefix; strip ASCII control
// characters alongside colons so authenticator apps always parse the label cleanly.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of ASCII control characters from TOTP issuer labels
const CONTROL_AND_COLON_RE = /[\u0000-\u001f\u007f:]+/g;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeHttpUrl(value?: string | null): URL | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Resolves the canonical TOTP issuer label from the deployment display name.
 *
 * Defaults to the product name (`WS Model Proxy`), never falls back to a slug,
 * and strips colons and control characters so Key URI parsing stays unambiguous.
 */
export function resolveTwoFactorIssuer(displayName?: string | null): string {
  const base = resolveAppName(displayName);
  const cleaned = base.replace(CONTROL_AND_COLON_RE, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : DEFAULT_APP_NAME;
}

/**
 * Resolves the absolute public URL of the 512px PNG logo for `otpauth://` `image=`.
 *
 * Uses the web app's public origin (`CORS_ORIGIN` on split-origin deployments,
 * otherwise `BETTER_AUTH_URL`) where `/pwa-512x512.png` is served.
 */
export function resolveTwoFactorLogoUrl(origins: {
  appOrigin?: string | null;
  baseUrl?: string | null;
}): string | undefined {
  const parsed = normalizeHttpUrl(origins.appOrigin) ?? normalizeHttpUrl(origins.baseUrl);
  if (!parsed) return undefined;
  return new URL(TWO_FACTOR_LOGO_PATH, parsed.origin).toString();
}

function extractAccountFromTotpPath(pathname: string, existingIssuer: string | null): string {
  const rawPath = pathname.replace(/^\/+/, "");
  if (rawPath.length === 0) return "";

  const rawColonIndex = rawPath.indexOf(":");
  if (rawColonIndex >= 0) {
    return safeDecodeURIComponent(rawPath.slice(rawColonIndex + 1));
  }

  const decoded = safeDecodeURIComponent(rawPath);
  const decodedColonIndex = decoded.indexOf(":");
  if (decodedColonIndex >= 0) {
    return decoded.slice(decodedColonIndex + 1);
  }

  if (existingIssuer && decoded === existingIssuer) {
    return "";
  }
  return decoded;
}

/**
 * Post-processes a Better Auth `otpauth://totp/...` URI so the label prefix,
 * `issuer` parameter, and `image` logo URL all come from one canonical source.
 *
 * Uses RFC 3986 percent-encoding (`%20`, never `+`) for query values so
 * authenticator apps render display names with spaces cleanly.
 */
export function formatTwoFactorTotpUri(
  totpURI: string,
  options: { issuer: string; imageUrl?: string | null },
): string {
  let parsed: URL;
  try {
    parsed = new URL(totpURI);
  } catch {
    return totpURI;
  }
  if (parsed.protocol !== "otpauth:" || parsed.hostname.toLowerCase() !== "totp") {
    return totpURI;
  }

  const issuer = resolveTwoFactorIssuer(options.issuer);
  const imageUrl = normalizeHttpUrl(options.imageUrl)?.toString();
  const account = extractAccountFromTotpPath(parsed.pathname, parsed.searchParams.get("issuer"));
  const encodedIssuer = encodeURIComponent(issuer);
  const label =
    account.length > 0 ? `${encodedIssuer}:${encodeURIComponent(account)}` : encodedIssuer;

  const params: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (lower === "issuer" || lower === "image") continue;
    params.push([key, value]);
  }
  params.push(["issuer", issuer]);
  if (imageUrl) {
    params.push(["image", imageUrl]);
  }

  const query = params
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `otpauth://totp/${label}?${query}`;
}

/**
 * Before-hook guard for `/two-factor/enable`: overwrites any client-supplied
 * `body.issuer` so callers cannot spoof a slug or unrelated organization name.
 */
export function enforceTwoFactorIssuerOnBeforeHook(
  ctx: { path?: string; body?: unknown },
  issuer: string,
): void {
  if (ctx.path !== "/two-factor/enable") return;
  if (typeof ctx.body !== "object" || ctx.body === null || Array.isArray(ctx.body)) return;
  (ctx.body as Record<string, unknown>).issuer = resolveTwoFactorIssuer(issuer);
}

type TotpUriHookContext = {
  path?: string;
  context: { returned?: unknown };
  json: (body: Record<string, unknown>) => unknown;
};

/**
 * After-hook post-processor for `/two-factor/enable` and `/two-factor/get-totp-uri`:
 * rewrites the returned `totpURI` through `formatTwoFactorTotpUri` while leaving
 * errors and non-TOTP responses (such as `{ method: "otp" }`) untouched.
 */
export function rewriteTwoFactorTotpUriResponse(
  ctx: TotpUriHookContext,
  options: { issuer: string; imageUrl?: string | null },
): unknown {
  if (!ctx.path || !TWO_FACTOR_TOTP_URI_PATHS.has(ctx.path)) return undefined;
  const returned = ctx.context.returned;
  if (
    !returned ||
    typeof returned !== "object" ||
    returned instanceof Error ||
    returned instanceof Response ||
    isAPIError(returned)
  ) {
    return undefined;
  }
  const body = returned as Record<string, unknown>;
  if (typeof body.totpURI !== "string") return undefined;
  const totpURI = formatTwoFactorTotpUri(body.totpURI, options);
  return ctx.json({ ...body, totpURI });
}
