import type { Context, Next } from "hono";

import {
  requireImpersonatorIsVerifiedAdmin,
  requireVerifiedAdminSession,
} from "./admin-session-gate";

// The only client-facing admin plugin operations we support. User management
// goes through oRPC so its transactions, access rules and audit cannot be bypassed.
const ADMIN_POST_PATHS = new Set([
  "/api/auth/admin/impersonate-user",
  "/api/auth/admin/stop-impersonating",
]);

export async function betterAuthAdminGate(c: Context, next: Next) {
  // Parse once; do not trim slashes, fold case or decode an alias into an allowed path.
  const path = new URL(c.req.url).pathname;
  if (c.req.method !== "POST" || !ADMIN_POST_PATHS.has(path)) {
    return c.json(
      {
        error: "USE_ORPC_USER_MANAGEMENT",
        error_description: "Use the oRPC users procedures for user management.",
      },
      403,
    );
  }
  // Only this exact POST checks the saved original actor. The target's role
  // never authorizes another management path, including near-misses.
  const result =
    path === "/api/auth/admin/stop-impersonating"
      ? await requireImpersonatorIsVerifiedAdmin(c.req.raw.headers)
      : await requireVerifiedAdminSession(c.req.raw.headers);
  if (!result.ok) {
    return c.json(
      { error: result.error, error_description: result.errorDescription },
      result.status,
    );
  }
  await next();
}
