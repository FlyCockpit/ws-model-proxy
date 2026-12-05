// ---------------------------------------------------------------------------
// MCP needs a secure public origin.
//
// With WMP_MCP_ENABLED on, the MCP resource URL is BETTER_AUTH_URL + "/mcp",
// and @better-auth/mcp accepts it only over https, or over plain http on a
// loopback host (local development). Anything else made the auth module throw
// a bare TypeError at import. This check refuses the same combination first,
// with a message that names both variables and both ways out.
// ---------------------------------------------------------------------------

function isIpv4Loopback(host: string): boolean {
  const octets = host.split(".");
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => octet === "0" || (/^[1-9]\d{0,2}$/.test(octet) && Number(octet) <= 255))
  );
}

/**
 * The loopback hosts @better-auth/mcp allows over plain http (via
 * `@better-auth/core/utils/host`'s `isLoopbackHost`): `localhost` and RFC 6761
 * `.localhost` subdomains (with optional trailing dots), `[::1]`, dotted-quad
 * `127.0.0.0/8` (no leading zeros), and IPv4-mapped IPv6 loopback
 * (`[::ffff:7f00:0]`–`[::ffff:7fff:ffff]` / `[::ffff:127.0.0.0/8]`).
 * Defined for WHATWG `URL#hostname` inputs (where IPv6 keeps its brackets and
 * ports are absent), matching `@better-auth/mcp`'s `validateMcpResource`.
 */
export function isMcpLoopbackHost(hostname: string): boolean {
  const lowered = hostname.toLowerCase();
  if (lowered === "[::1]") return true;
  if (/^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(lowered)) return true;
  if (lowered.startsWith("[::ffff:") && lowered.endsWith("]")) {
    return isIpv4Loopback(lowered.slice("[::ffff:".length, -1));
  }
  const stripped = lowered.replace(/\.+$/, "");
  return stripped === "localhost" || stripped.endsWith(".localhost") || isIpv4Loopback(stripped);
}

/**
 * The startup error for an MCP-enabled server whose BETTER_AUTH_URL is plain
 * http on a non-loopback host, or null when the combination is valid.
 * `betterAuthUrl` is the validated origin (env's `originUrl`).
 */
export function mcpOriginProblem({
  mcpEnabled,
  betterAuthUrl,
}: {
  mcpEnabled: boolean;
  betterAuthUrl: string;
}): string | null {
  if (!mcpEnabled) return null;
  const url = new URL(betterAuthUrl);
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && isMcpLoopbackHost(url.hostname)) return null;
  return (
    `[env] BETTER_AUTH_URL=${url.origin} uses plain http on a host that is not loopback, ` +
    "and the MCP server (WMP_MCP_ENABLED, on by default) requires https there. Fix one of: " +
    "set BETTER_AUTH_URL to the public https origin (e.g. https://wsmp.example.com); " +
    "for local use only, set it to http://localhost:<port> or http://127.0.0.1:<port>; " +
    "or set WMP_MCP_ENABLED=false to run without the MCP server."
  );
}
